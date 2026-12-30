// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkResult, uploadCheckResult } from '../packages/sdk/src/check-upload.js';
import { reserveOut } from '../packages/sdk/src/server/report.js';

const run = { id: '3f0f2f0a-5a53-4f0e-9d8e-0d8d1c9b7a11', createdAt: '2026-12-29T12:00:00.000Z' };
const webhook = {
  schemaVersion: 'webhook-report/1',
  id: 'my-app',
  run,
  cases: [
    {
      flow: 'buy credits',
      case: 'sent twice',
      verdict: 'fail',
      reason: 'Delivered once, /users/ann@corp.io/credits was 100. Sent twice, it was 200.',
      deliveries: [{ event: 'evt_1', answers: [200] }],
      stateAfter: { users: [{ name: 'PRIVATE ROW' }] },
    },
  ],
};
const server = (check: string) => ({
  schemaVersion: 'server-report/1',
  id: 'my-server',
  run,
  server: { era: 'modern', protocolVersion: '2025-11-25' },
  cases: [{ check, tool: 'add', case: 'lost reply', verdict: 'pass', reason: 'One write.', sent: { note: 'PRIVATE ROW' } }],
});
const destination = {
  url: 'https://tracedojo.example',
  project: '11111111-1111-4111-8111-111111111111',
  token: `td_upload_${'a'.repeat(64)}`,
};

test('a saved result carries verdicts and reasons, never database rows or tool input', () => {
  const result = checkResult(webhook)!;
  assert.deepEqual(result, {
    schemaVersion: 'check-result/1',
    runId: run.id,
    createdAt: run.createdAt,
    kind: 'webhook',
    name: 'my-app',
    cases: [
      {
        target: 'buy credits',
        case: 'sent twice',
        verdict: 'fail',
        reason: 'Delivered once, /users/redacted@private.invalid/credits was 100. Sent twice, it was 200.',
      },
    ],
  });
  assert.equal(checkResult(server('retry'))!.kind, 'server-retry');
  assert.equal(checkResult(server('scan'))!.kind, 'server-scan');
  assert.doesNotMatch(JSON.stringify([result, checkResult(server('scan'))]), /PRIVATE ROW/);
});

test('an agent test report is left to the other uploader', () => {
  assert.equal(checkResult({ schemaVersion: '1', reportType: 'workflow' }), undefined);
  assert.equal(checkResult(null), undefined);
});

test('a report without a run ID or without results says what to do', () => {
  const { run: _run, ...old } = webhook;
  assert.throws(() => checkResult(old), /Run the check again with --out/);
  assert.throws(() => checkResult({ ...webhook, cases: [] }), /no results/);
});

test('--out gives every saved run its own ID, so two identical runs are two results', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'dojo-check-'));
  try {
    const saved = [];
    for (const name of ['a.json', 'b.json']) {
      const out = await reserveOut(join(folder, name));
      assert.ok(out && typeof out !== 'string');
      const { run: _run, ...report } = webhook;
      await out.save(report);
      saved.push(checkResult(JSON.parse(await readFile(join(folder, name), 'utf8')))!);
    }
    assert.notEqual(saved[0]!.runId, saved[1]!.runId);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('uploading sends one result with the token and links to the checks page', async () => {
  let sent: { url: string; init: RequestInit } | undefined;
  const message = await uploadCheckResult(checkResult(webhook)!, destination, async (url, init) => {
    sent = { url: String(url), init: init! };
    return Response.json({ inserted: 1, duplicates: 0, runIds: ['run_1'] }, { status: 201 });
  });
  assert.equal(sent!.url, `${destination.url}/api/projects/${destination.project}/runs`);
  assert.equal((sent!.init.headers as Record<string, string>).Authorization, `Bearer ${destination.token}`);
  assert.equal(JSON.parse(String(sent!.init.body)).schemaVersion, 'check-result/1');
  assert.equal(message, `Uploaded 1 new result. ${destination.url}/projects/${destination.project}/checks`);
});

test('a free plan and a wrong token get different, useful messages', async () => {
  const upload = (status: number) =>
    uploadCheckResult(checkResult(webhook)!, destination, async () => Response.json({}, { status }));
  await assert.rejects(upload(402), /HTTP 402.*Solo or Team plan.*pricing/s);
  await assert.rejects(upload(401), /HTTP 401.*token/s);
  await assert.rejects(
    uploadCheckResult(checkResult(webhook)!, { ...destination, url: 'http://example.com' }, async () => {
      throw new Error('must not send');
    }),
    /HTTPS/,
  );
});
