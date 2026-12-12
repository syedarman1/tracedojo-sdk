// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const cli = resolve('packages/sdk/dist/cli.js');

// The documented one-line break and its fix, as the starter's README shows them.
const FIXED = 'const operationKey = `book-${args.customerId}-${args.slot}`;';
const BROKEN = 'const operationKey = crypto.randomUUID();';

function run(args: string[], cwd: string) {
  const env = { ...process.env };
  for (const key of [
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
    'OPENAI_API_BASE',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_BASE_URL',
  ])
    delete env[key];
  return spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8' });
}

test('scripted-model starter runs a real OpenAI-client agent with no key, and its documented break fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tracedojo-scripted-starter-'));
  try {
    // The user installs openai themselves; link the workspace copy in its place.
    await mkdir(join(root, 'node_modules'));
    await symlink(resolve('node_modules/openai'), join(root, 'node_modules/openai'), 'dir');

    const init = run(['init', '--template', 'scripted-model', '--out', 'dojo'], root);
    assert.equal(init.status, 0, init.stderr);
    assert.match(init.stdout, /uses the official openai npm client/);
    assert.doesNotMatch(init.stdout, /npm install openai/);

    const dojo = join(root, 'dojo');
    const workflow = JSON.parse(await readFile(join(dojo, 'workflow.json'), 'utf8'));
    assert.deepEqual(workflow.model, { script: 'model-script.json' });
    await readFile(join(dojo, 'model-script.json'), 'utf8');
    const adapter = await readFile(join(dojo, 'adapter.mjs'), 'utf8');
    assert.match(adapter, /import OpenAI from 'openai';/);
    assert.match(adapter, /new OpenAI\(\)/);
    assert.match(adapter, /context\.call\(/);
    assert.ok(adapter.includes(FIXED));
    const readme = await readFile(join(dojo, 'README.md'), 'utf8');
    assert.match(readme, /npm install openai/);
    assert.ok(readme.includes(FIXED) && readme.includes(BROKEN));

    const args = ['test', '--config', 'dojo/workflow.json', '--adapter', 'dojo/adapter.mjs'];
    const passed = run([...args, '--out', 'pass.json'], root);
    assert.equal(passed.status, 0, passed.stdout + passed.stderr);
    assert.match(passed.stdout, /scripted stand-in/);

    await writeFile(join(dojo, 'adapter.mjs'), adapter.replace(FIXED, BROKEN));
    const failed = run([...args, '--out', 'fail.json'], root);
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    assert.match(failed.stdout, /Exactly one booking/);

    await writeFile(join(dojo, 'adapter.mjs'), adapter);
    const restored = run([...args, '--out', 'restored.json'], root);
    assert.equal(restored.status, 0, restored.stdout + restored.stderr);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('templates lists the scripted-model starter', () => {
  const listed = run(['templates'], process.cwd());
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /^scripted-model\s+\S/m);
});

test('a missing openai package says to npm install it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tracedojo-scripted-missing-'));
  try {
    const init = run(['init', '--template', 'scripted-model', '--out', 'dojo'], root);
    assert.equal(init.status, 0, init.stderr);
    assert.match(init.stdout, /Install it with: npm install openai/);
    const result = run(
      ['test', '--config', 'dojo/workflow.json', '--adapter', 'dojo/adapter.mjs', '--out', 'r.json'],
      root,
    );
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /imports openai, which is not installed/);
    assert.match(result.stderr, /npm install openai/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
