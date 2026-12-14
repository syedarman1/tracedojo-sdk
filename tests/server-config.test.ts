// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';
import { parseServerConfig } from '../packages/sdk/src/server/config.js';
import {
  formatServerReport,
  serverExitCode,
  type ServerReport,
} from '../packages/sdk/src/server/report.js';

const minimal = {
  schemaVersion: 'server/1',
  id: 'payments',
  server: { command: ['node', 'server.mjs'] },
};

test('server/1 config fills defaults', () => {
  const config = parseServerConfig(minimal);
  assert.equal(config.allowWrites, false);
  assert.equal(config.timeoutMs, 10000);
  assert.equal(config.state, undefined);
});

test('server/1 config accepts the full shape', () => {
  const config = parseServerConfig({
    ...minimal,
    server: { url: 'http://127.0.0.1:9000/mcp', headers: { authorization: 'Bearer x' } },
    tools: { charge: 'write', 'list.charges': 'read' },
    state: { reset: ['node', 'state.mjs', 'reset'], probe: ['node', 'state.mjs', 'probe'], cwd: '.', env: { STATE_FILE: 's.json' } },
    allowWrites: true,
    timeoutMs: 2000,
    retry: {
      tools: {
        charge: {
          arguments: { amount: 5, idempotencyKey: 'k' },
          ignore: ['/charges/0/id'],
          compare: ['/charges'],
        },
      },
    },
  });
  assert.equal(config.allowWrites, true);
  assert.deepEqual(config.retry?.tools.charge?.ignore, ['/charges/0/id']);
});

test('server/1 config is strict', () => {
  assert.throws(() => parseServerConfig({ ...minimal, extra: 1 }));
  assert.throws(() => parseServerConfig({ ...minimal, schemaVersion: 'proxy/1' }));
  assert.throws(() => parseServerConfig({ ...minimal, server: { command: [] } }));
  assert.throws(() => parseServerConfig({ ...minimal, state: { reset: ['x'] } }));
  assert.throws(() => parseServerConfig({ ...minimal, tools: { charge: 'delete' } }));
  assert.throws(() =>
    parseServerConfig({
      ...minimal,
      retry: { tools: { charge: { arguments: {}, ignore: ['charges'] } } },
    }),
  );
});

const report = (verdicts: ('pass' | 'fail' | 'inconclusive')[]): ServerReport => ({
  schemaVersion: 'server-report/1',
  id: 'payments',
  server: { era: 'legacy', protocolVersion: '2025-11-25' },
  cases: verdicts.map((verdict, i) => ({
    check: 'scan',
    tool: 'charge',
    case: `case-${i}`,
    verdict,
    reason: `reason ${i}`,
    sent: { amount: 'x' },
    reply: { error: { code: -32602 } },
  })),
});

test('server report exit codes', () => {
  assert.equal(serverExitCode(report(['pass', 'pass'])), 0);
  assert.equal(serverExitCode(report(['pass', 'fail', 'inconclusive'])), 1);
  assert.equal(serverExitCode(report(['pass', 'inconclusive'])), 3);
  assert.equal(serverExitCode(report([])), 3);
});

test('server report prints input, reply and reason for every case', () => {
  const text = formatServerReport(report(['pass', 'fail']));
  assert.match(text, /FAIL\s+scan charge case-1/);
  assert.match(text, /reason 1/);
  assert.match(text, /sent: \{"amount":"x"\}/);
  assert.match(text, /reply: \{"error":\{"code":-32602\}\}/);
});

test('tracedojo server subcommands are wired and not built yet', async () => {
  const run = (args: string[]) =>
    new Promise<{ code: number | null; out: string }>((done) => {
      const child = execFile(process.execPath, [resolve('packages/sdk/dist/cli.js'), ...args], (error, stdout, stderr) =>
        done({ code: child.exitCode, out: stdout + stderr }),
      );
    });
  for (const sub of ['scan', 'retry', 'demo']) {
    const { code, out } = await run(['server', sub]);
    assert.equal(code, 2);
    assert.match(out, /not built yet/);
  }
  const { code, out } = await run(['server', 'nope']);
  assert.equal(code, 2);
  assert.match(out, /tracedojo server <scan\|retry\|demo>/);
});
