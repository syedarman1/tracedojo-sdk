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
  assert.match(demo.stdout, /tracedojo@[\d.]+ explain .*before\.json/);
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
  assert.match(passed.stdout, /All 2 runs passed: 1 control and 1 fault run\./);
  assert.match(passed.stdout, /What the agent saw:/);
  assert.match(passed.stdout, /What changed:/);
  const missing = spawnSync(process.execPath, [cli, 'explain'], { encoding: 'utf8' });
  assert.equal(missing.status, 2);
});

test('demo pins explain to the running version, however the CLI was launched', async () => {
  // `npx tracedojo@X` installs both packages and runs the SDK's own bin, not the
  // wrapper, so the SDK pins to its own version. The journey gate keeps the
  // wrapper and the SDK on that same version.
  const dir = await mkdtemp(join(tmpdir(), 'tracedojo-pin-'));
  try {
    const { version } = JSON.parse(await readFile(resolve('packages/sdk/package.json'), 'utf8'));
    const pinned = `npx tracedojo@${version} explain`;
    for (const [label, entry] of [
      ['sdk', cli],
      ['wrapper', resolve('packages/npx/cli.mjs')],
    ]) {
      const run = spawnSync(process.execPath, [entry, 'demo', '--out', label], {
        encoding: 'utf8',
        cwd: dir,
      });
      assert.equal(run.status, 0, run.stderr);
      assert.ok(run.stdout.includes(`${pinned} ${label}/before.json`), run.stdout);
      assert.ok(run.stdout.includes(`${pinned} ${label}/after.json`), run.stdout);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
