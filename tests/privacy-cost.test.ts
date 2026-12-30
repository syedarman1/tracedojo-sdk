// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeJson } from '../packages/sdk/src/privacy.js';

// The old email pattern started again from every character of a long unbroken
// run, so 64 KB took seconds and this much would take minutes.
for (const [name, text] of Object.entries({
  'one long word': 'a'.repeat(100_000),
  'a domain with no ending': `a@${'1.'.repeat(50_000)}`,
  both: `${'a'.repeat(50_000)}@${'1.'.repeat(25_000)}`,
}))
  test(`hiding private data stays fast on ${name}`, () => {
    const started = performance.now();
    assert.equal(sanitizeJson(text), text);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1000, `took ${Math.round(elapsed)} ms`);
  });

test('emails are hidden exactly as before', () => {
  const old = (value: string) =>
    value.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, (address) =>
      /@(?:[a-z0-9.-]+\.)?(?:example(?:\.(?:com|net|org))?|invalid|test|localhost)$/i.test(address)
        ? address
        : 'redacted@private.invalid',
    );
  const pieces = ['a', 'B.c', '@', '@', '.', '.com', 'example', '.test', '.c1', '-', '+', '%', '_', ' ', ',', 'é', 'io'];
  // A fixed sequence, so a failure can be repeated.
  let seed = 7;
  const next = () => (seed = (seed * 48271) % 2147483647);
  for (let i = 0; i < 20_000; i++) {
    const text = Array.from({ length: 1 + (next() % 12) }, () => pieces[next() % pieces.length]).join('');
    assert.equal(sanitizeJson(text), old(text), JSON.stringify(text));
  }
});
