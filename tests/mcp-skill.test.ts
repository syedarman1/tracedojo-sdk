// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const cli = resolve('packages/sdk/dist/cli.js');

test('skill installs and refuses to overwrite', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dojo-skill-'));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
  try {
    const first = run('skill');
    assert.equal(first.status, 0, first.stderr);
    const path = join(cwd, '.claude/skills/prove-the-fix/SKILL.md');
    const text = await readFile(path, 'utf8');
    assert.match(text, /^---\nname: prove-the-fix\n/);
    assert.match(text, /explain_failure/);
    await writeFile(path, 'edited');
    const again = run('skill');
    assert.equal(again.status, 2);
    assert.match(again.stderr, /already exists\. Delete it or pass --out\./);
    assert.equal(await readFile(path, 'utf8'), 'edited');
    assert.equal(run('skill', '--out', 'elsewhere').status, 0);
    assert.match(await readFile(join(cwd, 'elsewhere/SKILL.md'), 'utf8'), /compare/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('package ships the skill without rebuilding dist', async () => {
  // Other test files run the built CLI in parallel; a rebuild here would
  // rewrite dist under them (prepack runs even with --dry-run).
  const built = (await stat(cli)).mtimeMs;
  const pack = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: resolve('packages/sdk'),
    encoding: 'utf8',
  });
  assert.equal(pack.status, 0, pack.stderr);
  const files = JSON.parse(pack.stdout)[0].files.map((f: { path: string }) => f.path);
  assert.ok(files.includes('skills/prove-the-fix/SKILL.md'));
  assert.equal((await stat(cli)).mtimeMs, built);
});

test('--version prints the SDK version', async () => {
  const { version } = JSON.parse(
    await readFile(resolve('packages/sdk/package.json'), 'utf8'),
  );
  for (const flag of ['--version', '-v']) {
    const result = spawnSync(process.execPath, [cli, flag], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), `@tracedojo/sdk ${version}`);
  }
});

test('demo points to explain, and explain prints the failure without an account', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tracedojo-explain-'));
  const demo = spawnSync(process.execPath, [cli, 'demo', '--out', join(dir, 'demo')], {
    encoding: 'utf8',
  });
  assert.equal(demo.status, 0, demo.stderr);
  assert.doesNotMatch(demo.stdout, /sign-in required/);
  assert.match(demo.stdout, /tracedojo explain .*before\.json/);
  const explained = spawnSync(
    process.execPath,
    [cli, 'explain', join(dir, 'demo', 'before.json')],
    { encoding: 'utf8' },
  );
  assert.equal(explained.status, 0, explained.stderr);
  assert.match(explained.stdout, /Failed checks:/);
  assert.match(explained.stdout, /What changed:/);
  const passed = spawnSync(
    process.execPath,
    [cli, 'explain', join(dir, 'demo', 'after.json')],
    { encoding: 'utf8' },
  );
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /All \d+ runs passed\./);
  const missing = spawnSync(process.execPath, [cli, 'explain'], { encoding: 'utf8' });
  assert.equal(missing.status, 2);
});

test('demo run through npx tracedojo pins explain to that version, for both reports', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tracedojo-pin-'));
  try {
    const { version } = JSON.parse(await readFile(resolve('packages/npx/package.json'), 'utf8'));
    const npx = spawnSync(
      process.execPath,
      [resolve('packages/npx/cli.mjs'), 'demo', '--out', 'pinned'],
      { encoding: 'utf8', cwd: dir },
    );
    assert.equal(npx.status, 0, npx.stderr);
    const pinned = `npx tracedojo@${version} explain`;
    assert.ok(npx.stdout.includes(`${pinned} pinned/before.json`), npx.stdout);
    assert.ok(npx.stdout.includes(`${pinned} pinned/after.json`), npx.stdout);
    // The SDK's own bin is a project install: npx runs that copy, so no pin.
    const local = spawnSync(process.execPath, [cli, 'demo', '--out', 'local'], {
      encoding: 'utf8',
      cwd: dir,
    });
    assert.equal(local.status, 0, local.stderr);
    assert.ok(local.stdout.includes('npx tracedojo explain local/before.json'), local.stdout);
    assert.ok(local.stdout.includes('npx tracedojo explain local/after.json'), local.stdout);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
