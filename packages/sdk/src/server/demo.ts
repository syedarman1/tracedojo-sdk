// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseServerConfig } from './config.js';
import { BAD_INPUT, formatServerReport, type ServerHandler, type ServerReport } from './report.js';
import { runRetryCheck } from './retry.js';

/** The payments MCP server that ships in templates/server. */
const fixture = (name: string) =>
  fileURLToPath(new URL(`../../templates/server/${name}`, import.meta.url));

/** The retry check on the bundled payments server: buggy (charges twice), then fixed (charges once). */
export async function runServerDemo(): Promise<{ before: ServerReport; after: ServerReport }> {
  const dir = await mkdtemp(join(tmpdir(), 'tracedojo-server-demo-'));
  try {
    const check = (buggy: boolean) => {
      const env = { STATE_FILE: join(dir, 'state.json') };
      return runRetryCheck(
        parseServerConfig({
          schemaVersion: 'server/1',
          id: buggy ? 'payments-buggy' : 'payments-fixed',
          server: {
            command: [process.execPath, fixture('payments-server.mjs')],
            env: buggy ? { ...env, BUGGY: '1' } : env,
          },
          state: {
            reset: [process.execPath, fixture('state.mjs'), 'reset'],
            probe: [process.execPath, fixture('state.mjs'), 'probe'],
            env,
          },
          timeoutMs: 3000,
          retry: {
            tools: {
              charge: {
                arguments: {
                  customerId: 'cus_demo',
                  amount: 500,
                  currency: 'usd',
                  idempotencyKey: 'order_1001',
                },
              },
            },
          },
        }),
        { baseDir: dir },
      );
    };
    return { before: await check(true), after: await check(false) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const runDemo: ServerHandler = async (argv) => {
  if (argv.length) {
    console.error('Use: tracedojo server demo');
    return BAD_INPUT;
  }
  console.log(`TraceDojo server demo: does a retried charge apply once?

A payments MCP server gets the same charge request twice: once after its reply
is lost, and once after the connection drops. Agents retry in both cases.
TraceDojo reads the payments state after each run and compares it with one call.
`);
  const { before, after } = await runServerDemo();
  console.log('1. Buggy server: it ignores the idempotencyKey.\n');
  console.log(formatServerReport(before));
  console.log('2. Fixed server: it returns the original charge for a repeated idempotencyKey.\n');
  console.log(formatServerReport(after));
  const reproduced =
    before.cases.length === 2 &&
    before.cases.every((c) => c.verdict === 'fail') &&
    after.cases.length === 2 &&
    after.cases.every((c) => c.verdict === 'pass');
  if (!reproduced) {
    console.error('The demo did not reproduce its expected double charge and fix.');
    return 1;
  }
  console.log(`The buggy server charged the customer twice. The fixed server charged exactly once.

Check your own server the same way: tracedojo server retry server.json
The setup is in the "Test your MCP server" section of the docs.`);
  return 0;
};
