// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BAD_INPUT, type ServerHandler } from '../server/report.js';
import { parseWebhookConfig } from './config.js';
import { formatWebhookReport, runWebhookCheck, type WebhookReport } from './retry.js';

const template = (name: string) => fileURLToPath(new URL(`../../templates/webhook/${name}`, import.meta.url));

/** The check on the credits app in templates/webhook: buggy, then fixed. */
export async function runWebhookDemo(): Promise<{ before: WebhookReport; after: WebhookReport }> {
  const config = JSON.parse(await readFile(template('webhook.json'), 'utf8')) as object;
  const check = async (buggy: boolean) => {
    const dir = await mkdtemp(join(tmpdir(), 'tracedojo-webhook-demo-'));
    const { BUGGY: _, ...env } = process.env;
    const child = spawn(process.execPath, ['--no-warnings', template('app.mjs')], {
      cwd: dir,
      env: { ...env, PORT: '0', ...(buggy ? { BUGGY: '1' } : {}) },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const exited = new Promise<void>((done) => child.once('exit', () => done()));
    try {
      const url = await new Promise<string>((done, fail) => {
        child.stdout.on('data', (chunk: Buffer) => {
          const match = /http:\S+/.exec(chunk.toString());
          if (match) done(match[0]);
        });
        child.once('error', fail);
        child.once('exit', () => fail(new Error('The demo app did not start.')));
      });
      return await runWebhookCheck(
        parseWebhookConfig({ ...config, id: buggy ? 'credits-buggy' : 'credits-fixed', url, settleMs: 100 }),
        { baseDir: dir },
      );
    } finally {
      child.kill();
      await exited;
      await rm(dir, { recursive: true, force: true });
    }
  };
  return { before: await check(true), after: await check(false) };
}

export const runDemo: ServerHandler = async (argv) => {
  if (argv.length) {
    console.error('Use: tracedojo webhook demo');
    return BAD_INPUT;
  }
  console.log(`TraceDojo webhook demo: does one payment count once?

A small app sells 100 credits and learns about payments from Stripe-style
webhooks. Stripe says the same event can arrive more than once. TraceDojo
delivers it once, then repeats it, and reads the app's database each time.
No Stripe account and no network: the events are made and signed here.
`);
  const { before, after } = await runWebhookDemo();
  console.log('1. Buggy app: it adds the credits every time.\n');
  console.log(formatWebhookReport(before));
  console.log('2. Fixed app: it records the payment and adds the credits in one step.\n');
  console.log(formatWebhookReport(after));
  if (!before.cases.every((c) => c.verdict === 'fail') || !after.cases.every((c) => c.verdict === 'pass')) {
    console.error('The demo did not reproduce its expected bug and fix.');
    return 1;
  }
  console.log(`One payment gave the buggy app's customer 200 or 300 credits. The fixed app gave 100.

Check your own app the same way: tracedojo webhook retry webhook.json
Setup: https://github.com/syedarman1/tracedojo-sdk/blob/main/docs/WEBHOOKS.md`);
  return 0;
};
