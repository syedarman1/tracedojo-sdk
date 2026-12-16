// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseServerConfig } from '../packages/sdk/src/server/config.js';
import { JSON_POINTER } from '../packages/sdk/src/pointer.js';

// Many slashes then a bad escape. A pattern that lets "/" match in two ways
// doubles its work with each slash and hangs long before 500 characters.
const hostile = '/'.repeat(27) + '~';

const config = (pointer: string) => ({
  schemaVersion: 'server/1',
  id: 'payments',
  server: { command: ['node', 'server.mjs'] },
  state: { reset: ['node', 'state.mjs', 'reset'], probe: ['node', 'state.mjs', 'probe'] },
  retry: { tools: { charge: { arguments: {}, compare: [pointer] } } },
});

test('a malformed JSON pointer in a server config is refused at once, not after a long hang', () => {
  const started = performance.now();
  assert.throws(() => parseServerConfig(config(hostile)));
  assert.ok(performance.now() - started < 100, `took ${Math.round(performance.now() - started)} ms`);
});

test('the pointer pattern still accepts and refuses what it did before', () => {
  for (const ok of ['', '/a/b', '/a~0b/~1', '/charges/0/id', '//', '/a b/é'])
    assert.ok(JSON_POINTER.test(ok), ok);
  for (const bad of ['a', '/a~2', '/~', 'a/b', hostile]) assert.ok(!JSON_POINTER.test(bad), bad);
  assert.doesNotThrow(() => parseServerConfig(config('/charges/0/id')));
});
