// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { BAD_INPUT, type ServerHandler } from '../server/report.js';
import { runDemo } from './demo.js';
import { runRetry } from './retry.js';

const usage = `Use: tracedojo webhook <retry|demo> ...
  tracedojo webhook demo                 # a bundled credits app, buggy then fixed
  tracedojo webhook retry webhook.json   # does a repeated webhook count once in yours?
  Docs: https://github.com/syedarman1/tracedojo-sdk/blob/main/docs/WEBHOOKS.md`;

export const runWebhookCli: ServerHandler = async (argv) => {
  if (argv[0] === 'retry') return runRetry(argv.slice(1));
  if (argv[0] === 'demo') return runDemo(argv.slice(1));
  if (argv[0] === '--help' || argv[0] === '-h') {
    console.log(usage);
    return 0;
  }
  console.error(usage);
  return BAD_INPUT;
};
