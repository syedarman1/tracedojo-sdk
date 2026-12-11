// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import test from 'node:test';
// @ts-expect-error plain ESM helper without type declarations
import { invocations, readDoc } from '../scripts/journey/docs.mjs';

test('journey docs: invocations know which CLI a command is for', () => {
  assert.deepEqual(invocations('npx tracedojo@0.6.0 demo', false), [
    { language: 'js', subcommand: 'demo', pin: '0.6.0' },
  ]);
  assert.deepEqual(invocations('npx --no-install tracedojo test --out x', false), [
    { language: 'js', subcommand: 'test', pin: undefined },
  ]);
  assert.deepEqual(invocations('tracedojo demo', true), [
    { language: 'python', subcommand: 'demo', pin: undefined },
  ]);
  assert.deepEqual(invocations('TRACEDOJO_UPLOAD_TOKEN=... tracedojo upload r.json', true), [
    { language: 'python', subcommand: 'upload', pin: undefined },
  ]);
  assert.deepEqual(
    invocations('claude mcp add tracedojo -- npx -y tracedojo@0.6.0 mcp', false),
    [{ language: 'js', subcommand: 'mcp', pin: '0.6.0' }],
  );
  assert.deepEqual(invocations('pip install tracedojo', true), []);
  assert.deepEqual(invocations('npx tracedojo --version', false), []);
});

test('journey docs: readDoc finds blocks, inline commands, pins, and Python claims', () => {
  const doc = [
    '# Guide',
    'Run `npx tracedojo@0.6.0 explain` on a report.',
    '```sh',
    'npm install @tracedojo/sdk@0.7.0',
    'npx tracedojo@0.6.0 test',
    '```',
    '### Python',
    'The Python CLI has `demo` and `test`, with the same flags and exit codes as the',
    'JavaScript CLI.',
    '```sh',
    'tracedojo demo   # no account needed',
    '```',
    '## Next',
    '```json',
    '{ "args": ["tracedojo", "nope"] }',
    '```',
  ].join('\n');
  const { commands, pins, claims } = readDoc('docs/X.md', doc);
  assert.deepEqual(
    commands.map((c: { line: number; language: string; subcommand: string }) => [
      c.line,
      c.language,
      c.subcommand,
    ]),
    [
      [2, 'js', 'explain'],
      [5, 'js', 'test'],
      [11, 'python', 'demo'],
    ],
  );
  assert.deepEqual(
    pins.map((p: { line: number; package: string; version: string }) => [
      p.line,
      p.package,
      p.version,
    ]),
    [
      [2, 'tracedojo', '0.6.0'],
      [4, '@tracedojo/sdk', '0.7.0'],
      [5, 'tracedojo', '0.6.0'],
    ],
  );
  assert.deepEqual(
    claims.map((c: { kind: string; line: number; commands?: string[] }) => [
      c.kind,
      c.line,
      c.commands,
    ]),
    [
      ['python-has', 8, ['demo', 'test']],
      ['python-same-as-js', 8, undefined],
    ],
  );
});
