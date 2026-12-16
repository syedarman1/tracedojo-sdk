// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
// `node state.mjs reset` empties the payments state; `node state.mjs probe` prints it.
// The state is the file STATE_FILE names, or payments-state.json in the folder this runs from.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

const file = process.env.STATE_FILE || 'payments-state.json';
const empty = JSON.stringify({ charges: [], refunds: [], audit: 0 });
if (process.argv[2] === 'reset') {
  // Rename into place, so a reader never sees a half-written file.
  writeFileSync(`${file}.reset.tmp`, empty);
  renameSync(`${file}.reset.tmp`, file);
}
else if (process.argv[2] === 'probe') process.stdout.write(existsSync(file) ? readFileSync(file, 'utf8') : empty);
else {
  process.stderr.write('Use: node state.mjs <probe|reset>\n');
  process.exit(2);
}
