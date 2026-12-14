// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
// `node dirty-exit.mjs <server.mjs>` runs a fixture server that saves one stale
// charge to STATE_FILE when it exits, like a server that flushes a cache on shutdown.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const file = process.env.STATE_FILE;
process.on('SIGTERM', () => process.exit(0));
process.on('exit', () => {
  const state = JSON.parse(readFileSync(file, 'utf8'));
  state.charges.push({ id: 'ch_stale', customerId: 'cus_0', amount: 1 });
  writeFileSync(file, JSON.stringify(state));
});

await import(pathToFileURL(resolve(process.argv[2])).href);
