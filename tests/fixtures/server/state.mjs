// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
// `node state.mjs reset` empties the payments state; `node state.mjs probe` prints it.
import { readFileSync, writeFileSync } from 'node:fs';

const file = process.env.STATE_FILE;
if (!file) {
  process.stderr.write('Set STATE_FILE.\n');
  process.exit(2);
}
if (process.argv[2] === 'reset')
  writeFileSync(file, JSON.stringify({ charges: [], refunds: [], audit: 0 }));
else if (process.argv[2] === 'probe') process.stdout.write(readFileSync(file, 'utf8'));
else {
  process.stderr.write('Use: node state.mjs <probe|reset>\n');
  process.exit(2);
}
