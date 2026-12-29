// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test, type TestContext } from 'node:test';
import { parseWebhookConfig } from '../packages/sdk/src/webhook/config.js';
import { runWebhookDemo } from '../packages/sdk/src/webhook/demo.js';
import { formatWebhookReport, runWebhookCheck, type WebhookReport } from '../packages/sdk/src/webhook/retry.js';

const app = resolve('tests/fixtures/webhook/app.mjs');
const cli = resolve('packages/sdk/dist/cli.js');

const paid = { id: 'evt_paid', type: 'checkout.session.completed', created: 100, data: { object: { id: 'cs_1' } } };
const active = { id: 'evt_active', type: 'customer.subscription.updated', created: 100, data: { object: { id: 'sub_1', status: 'active' } } };
const canceled = { id: 'evt_canceled', type: 'customer.subscription.deleted', created: 200, data: { object: { id: 'sub_1', status: 'canceled' } } };
const buy = { name: 'buy credits', events: [{ body: paid }] };
const cancel = { name: 'cancel', events: [{ body: active }, { body: canceled }] };

async function start(t: TestContext, flaws = '', env: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'tracedojo-webhook-'));
  const file = join(dir, 'app.db');
  const child = spawn(process.execPath, ['--no-warnings', app], {
    env: { ...process.env, DB_FILE: file, FLAWS: flaws, ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    child.kill();
    await rm(dir, { recursive: true, force: true });
  });
  const url = await new Promise<string>((done, fail) => {
    child.stdout.on('data', (chunk: Buffer) => {
      const match = /listening (\S+)/.exec(chunk.toString());
      if (match) done(match[1]!);
    });
    child.once('exit', () => fail(new Error('fixture exited')));
  });
  return { dir, file, url };
}

const config = (url: string, flows: object[], extra: object = {}) => ({
  schemaVersion: 'webhook/1',
  id: 'shop',
  url,
  sign: { type: 'stripe', secret: 'test_secret' },
  state: { sqlite: 'app.db' },
  settleMs: 50,
  timeoutMs: 2000,
  flows,
  ...extra,
});

async function check(t: TestContext, flaws: string, flows: object[], extra: object = {}, env?: Record<string, string>) {
  const { dir, url } = await start(t, flaws, env);
  return runWebhookCheck(parseWebhookConfig(config(url, flows, extra)), { baseDir: dir });
}

const verdicts = (report: WebhookReport) => Object.fromEntries(report.cases.map((c) => [c.case, c.verdict]));
const reason = (report: WebhookReport, name: string) => report.cases.find((c) => c.case === name)!.reason;

const run = (args: string[], cwd: string, env: Record<string, string> = {}) =>
  new Promise<{ code: number; out: string }>((done) =>
    execFile(process.execPath, [cli, ...args], { cwd, env: { ...process.env, ...env } }, (error, stdout, stderr) =>
      done({ code: error ? Number(error.code) : 0, out: stdout + stderr }),
    ),
  );

// Most of the time here is spent waiting for apps to settle, so the tests overlap.
describe('webhook retry', { concurrency: 6 }, () => {
  test('a correct app passes every case, and the report names what was left out', async (t) => {
    const report = await check(t, '', [buy, cancel]);
    assert.deepEqual(
      report.cases.map((c) => [c.flow, c.case, c.verdict]),
      [
        ['buy credits', 'sent twice', 'pass'],
        ['buy credits', 'three at once', 'pass'],
        ['buy credits', 'new event, same object', 'pass'],
        ['cancel', 'sent twice', 'pass'],
        ['cancel', 'three at once', 'pass'],
        ['cancel', 'new event, same object', 'pass'],
        ['cancel', 'newest first', 'pass'],
      ],
      formatWebhookReport(report),
    );
    assert.match(reason(report, 'sent twice'), /\/users\/\*\/updated_at/);
    assert.match(reason(report, 'sent twice'), /\/payments\/\*\/receipt/);
  });

  test('an app with no dedupe adds the credits again', async (t) => {
    const report = await check(t, 'none-seen', [buy]);
    assert.deepEqual(verdicts(report), { 'sent twice': 'fail', 'three at once': 'fail', 'new event, same object': 'fail' });
    assert.equal(reason(report, 'sent twice'), 'Delivered once, /users/*/credits was 100. Sent twice, it was 200.');
    assert.match(reason(report, 'three at once'), /it was 300\.$/);
  });

  test('a check-then-write race fails only when deliveries overlap', async (t) => {
    assert.deepEqual(verdicts(await check(t, 'race', [buy])), {
      'sent twice': 'pass',
      'three at once': 'fail',
      'new event, same object': 'pass',
    });
  });

  test('dedupe on the event ID alone fails on a second event for one payment', async (t) => {
    assert.deepEqual(verdicts(await check(t, 'event-id', [buy])), {
      'sent twice': 'pass',
      'three at once': 'pass',
      'new event, same object': 'fail',
    });
  });

  test('an old event that arrives last brings back a canceled status, which is only text', async (t) => {
    const report = await check(t, 'late', [cancel]);
    assert.equal(verdicts(report)['newest first'], 'fail');
    assert.match(reason(report, 'newest first'), /\/users\/\*\/status was "canceled"\. .*it was "active"\./);
  });

  test('rows that hold the event ID are inconclusive until the config says what they are', async (t) => {
    for (const flaw of ['log', 'ledger']) {
      const report = await check(t, flaw, [buy]);
      assert.deepEqual(new Set(report.cases.map((c) => c.verdict)), new Set(['inconclusive']), flaw);
      assert.match(report.cases[0]!.reason, /\/deliveries/);
    }
    assert.deepEqual(verdicts(await check(t, 'log', [{ ...buy, ignore: ['/deliveries'] }])), {
      'sent twice': 'pass',
      'three at once': 'pass',
      'new event, same object': 'pass',
    });
    const ledger = await check(t, 'ledger', [{ ...buy, compare: ['/deliveries'] }]);
    assert.equal(verdicts(ledger)['sent twice'], 'fail');
    assert.equal(reason(ledger, 'sent twice'), 'Delivered once, /deliveries had 1 row. Sent twice, it had 2.');
  });

  test('an app that remembers payments outside the state is never a pass', async (t) => {
    const report = await check(t, 'memory', [buy]);
    assert.deepEqual([...new Set(report.cases.map((c) => c.verdict))], ['inconclusive']);
    assert.match(report.cases[0]!.reason, /remembers/);
    // The status changes on both runs, so only the credits show that the second run was skipped.
    const mixed = { name: 'mixed', events: [{ body: active }, { body: paid }] };
    const both = await check(t, 'memory', [mixed]);
    assert.deepEqual([...new Set(both.cases.map((c) => c.verdict))], ['inconclusive']);
    assert.match(both.cases[0]!.reason, /\/users\/\*\/credits.*remembers/);
  });

  test('work done after the answer is waited for', async (t) => {
    assert.equal(verdicts(await check(t, 'queue,none-seen', [buy]))['sent twice'], 'fail');
  });

  test('a refused delivery is sent again, as a provider would', async (t) => {
    const report = await check(t, 'busy', [buy]);
    assert.deepEqual([...new Set(report.cases.map((c) => c.verdict))], ['pass'], formatWebhookReport(report));
    const statuses = report.cases.find((c) => c.case === 'three at once')!.deliveries.flatMap((d) => d.answers);
    assert.ok(statuses.includes(409));
  });

  test('a repeat that is always refused passes on state, and the reason says so', async (t) => {
    const report = await check(t, 'refuse', [buy]);
    assert.equal(verdicts(report)['sent twice'], 'pass');
    assert.match(reason(report, 'sent twice'), /never accepted.*HTTP 500/);
  });

  test('nothing to see, a wrong secret, or no server is inconclusive', async (t) => {
    assert.match((await check(t, 'deaf', [buy])).cases[0]!.reason, /changed nothing/);
    const wrong = await check(t, '', [buy], { sign: { type: 'stripe', secret: 'other' } });
    assert.equal(wrong.cases[0]!.verdict, 'inconclusive');
    assert.match(wrong.cases[0]!.reason, /HTTP 400.*secret/);
    const { dir } = await start(t);
    const down = await runWebhookCheck(parseWebhookConfig(config('http://127.0.0.1:9/', [buy])), { baseDir: dir });
    assert.match(down.cases[0]!.reason, /no answer/);
    assert.equal(down.cases[0]!.verdict, 'inconclusive');
  });

  test('GitHub, Shopify, Standard Webhooks and unsigned deliveries are accepted', async (t) => {
    const { id: _, ...body } = paid;
    const flow = { name: 'buy', events: [{ body }] };
    for (const sign of [
      { type: 'github', secret: 'test_secret' },
      { type: 'shopify', secret: 'test_secret' },
      { type: 'standard-webhooks', secret: 'whsec_test_secret' },
      { type: 'none' },
    ]) {
      const report = await check(t, 'none-seen', [flow], { sign }, { UNSIGNED: '1' });
      assert.deepEqual(verdicts(report), { 'sent twice': 'fail', 'three at once': 'fail' }, sign.type);
    }
  });

  test('the database is put back as it was found', async (t) => {
    const { dir, file, url } = await start(t, 'none-seen');
    await runWebhookCheck(parseWebhookConfig(config(url, [buy])), { baseDir: dir });
    const db = new DatabaseSync(file);
    assert.equal((db.prepare('SELECT credits FROM users').get() as { credits: number }).credits, 0);
    db.close();
  });

  test('config: remote hosts, live events and missing resets are refused', () => {
    const parse = (extra: object, flows: object[] = [buy]) => () => parseWebhookConfig(config('http://127.0.0.1:1/', flows, extra));
    assert.throws(parse({ url: 'https://shop.example.com/webhook' }), /allowRemote/);
    assert.doesNotThrow(parse({ url: 'https://staging.example.com/webhook', allowRemote: true }));
    assert.doesNotThrow(parse({ url: 'http://localhost:3000/webhook' }));
    assert.throws(parse({}, [{ name: 'live', events: [{ body: { ...paid, livemode: true } }] }]), /live/);
    assert.throws(parse({ state: { probe: ['node', 'probe.mjs'] } }), /reset/);
    assert.throws(parse({}, [{ name: 'no id', events: [{ body: { type: 'x' } }] }]), /id/);
  });

  test('CLI: reads events from files, saves a report without the secret, and never overwrites it', async (t) => {
    const { dir, url } = await start(t, 'none-seen');
    await writeFile(join(dir, 'paid.json'), JSON.stringify(paid));
    await writeFile(
      join(dir, 'webhook.json'),
      JSON.stringify(
        config(url, [{ name: 'buy credits', events: [{ file: 'paid.json' }] }], {
          sign: { type: 'stripe', secret: '${HOOK_SECRET}' },
        }),
      ),
    );
    const args = ['webhook', 'retry', 'webhook.json', '--out', 'report.json'];
    const first = await run(args, dir, { HOOK_SECRET: 'test_secret' });
    assert.equal(first.code, 1, first.out);
    assert.match(first.out, /FAIL +buy credits: sent twice/);
    const saved = await readFile(join(dir, 'report.json'), 'utf8');
    assert.equal(JSON.parse(saved).schemaVersion, 'webhook-report/1');
    assert.doesNotMatch(saved, /test_secret/);
    const second = await run(args, dir, { HOOK_SECRET: 'test_secret' });
    assert.equal(second.code, 2);
    assert.match(second.out, /already exists/);
  });

  test('CLI: bad input exits 2 and leaves no report', async (t) => {
    const { dir, url } = await start(t);
    assert.equal((await run(['webhook'], dir)).code, 2);
    assert.equal((await run(['webhook', '--help'], dir)).code, 0);
    assert.equal((await run(['webhook', 'retry', 'none.json'], dir)).code, 2);
    await writeFile(join(dir, 'bad.json'), JSON.stringify({ ...config(url, [buy]), bogus: 1 }));
    const bad = await run(['webhook', 'retry', 'bad.json', '--out', 'r.json'], dir);
    assert.equal(bad.code, 2);
    assert.match(bad.out, /bogus/);
    await assert.rejects(access(join(dir, 'r.json')));
  });

  test('the bundled demo shows the buggy app failing and the fixed one passing', async () => {
    const { before, after } = await runWebhookDemo();
    assert.ok(before.cases.every((c) => c.verdict === 'fail'), formatWebhookReport(before));
    assert.ok(after.cases.every((c) => c.verdict === 'pass'), formatWebhookReport(after));
  });
});
