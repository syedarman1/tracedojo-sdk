// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { runDemo } from './demo.js';
import { runInit } from './init.js';
import { BAD_INPUT, type ServerHandler } from './report.js';
import { runRetry } from './retry.js';
import { runScan } from './scan.js';

export type { ServerHandler };

export const serverUsage = `Use: tracedojo server <init|scan|retry|demo> ...
  tracedojo server init --sqlite app.db -- node server.mjs  # write server.json for you
  tracedojo server scan config.json        # bad input to every tool
  tracedojo server scan -- node server.mjs # no config
  tracedojo server scan --url http://127.0.0.1:3000/mcp
  tracedojo server retry config.json       # does a retried write apply once?
  tracedojo server demo                    # the retry check on a bundled payments server
  Docs: https://tracedojo.com/docs#test-your-mcp-server`;

const handlers: Record<string, ServerHandler> = {
  init: runInit,
  scan: runScan,
  retry: runRetry,
  demo: runDemo,
};

export async function runServerCli(argv: string[]): Promise<number> {
  if (argv[0] === '--help' || argv[0] === '-h') {
    console.log(serverUsage);
    return 0;
  }
  const handler = handlers[argv[0] ?? ''];
  if (!handler || !Object.hasOwn(handlers, argv[0]!)) {
    console.error(serverUsage);
    return BAD_INPUT;
  }
  return handler(argv.slice(1));
}
