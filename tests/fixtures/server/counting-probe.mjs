// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
// The fixture state probe, except that probe number FAIL_AT (counted in
// COUNT_FILE) exits 1 with a message on stderr, like a database that drops out.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const count = (existsSync(process.env.COUNT_FILE) ? Number(readFileSync(process.env.COUNT_FILE, 'utf8')) : 0) + 1;
writeFileSync(process.env.COUNT_FILE, String(count));
if (count === Number(process.env.FAIL_AT)) {
  process.stderr.write('connection to the test database was lost\n');
  process.exit(1);
}
const state = join(dirname(fileURLToPath(import.meta.url)), 'state.mjs');
process.stdout.write(execFileSync(process.execPath, [state, 'probe'], { encoding: 'utf8' }));
