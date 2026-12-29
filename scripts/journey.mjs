// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
//
// Pre-release newcomer journey. Packs the npm packages and builds the Python
// wheel, installs each into a fresh empty folder the way a user would (never the
// workspace source), then checks that what the docs tell a newcomer is what the
// packages do:
//
//   1. docs:    every `tracedojo <subcommand>` in the newcomer docs exists in the
//               CLI it is shown for, and every version pin matches the packages.
//   2. claims:  where the docs say what the Python CLI has, or that it matches the
//               JavaScript CLI, the installed Python CLI really does.
//   3. journey: demo, explain, init, test, break (exit 1), restore (exit 0),
//               compare, and --version, for JavaScript and for Python.
//
// No paid model calls and no publishing. npm still fetches the SDK's public
// dependencies (zod) from the registry. Run with `npm run journey`.
//
// Known failures are product bugs other changes are fixing. Each one is detected
// by the feature being absent, so the moment the feature ships its assertions run
// strictly with no edit here. Set JOURNEY_STRICT=1 to fail on them anyway.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {

  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { NEWCOMER_COMMANDS, NEWCOMER_DOCS, readDoc } from './journey/docs.mjs';

const repository = resolve(import.meta.dirname, '..');
const strict = process.env.JOURNEY_STRICT === '1';
const keep = process.env.JOURNEY_KEEP === '1';
const started = Date.now();

// Each known failure names the finding or decision it belongs to. Its assertions
// are reported but do not fail the run. An entry that no check hits is stale and
// fails the run, so each one goes strict the moment its fix lands: remove it then.
const KNOWN_FAILURES = {
};

const failures = [];
const knownHits = [];
const timings = [];

function log(message) {
  console.log(message);
}

/** Runs one named check; a failure is recorded and the journey continues. */
async function check(name, fn) {
  const t = Date.now();
  const knownBefore = knownHits.length;
  try {
    await fn();
    log(knownHits.length > knownBefore ? `  xfail ${name}` : `  ok    ${name}`);
  } catch (error) {
    failures.push({ name, error });
    log(`  FAIL  ${name}\n${indent(error.message ?? String(error))}`);
  } finally {
    timings.push({ name, ms: Date.now() - t });
  }
}

/** Marks a check as a known failure while `stillBroken` says the feature is absent. */
function knownFailure(id, what) {
  const known = KNOWN_FAILURES[id];
  assert.ok(known, `Unknown known-failure id ${id}`);
  if (strict) throw new Error(`${what}\n(${known.finding}; JOURNEY_STRICT=1)`);
  knownHits.push({ id, what, ...known });
  log(`  known ${what}\n        → ${known.finding}`);
}

function indent(text) {
  return String(text)
    .split('\n')
    .slice(0, 40)
    .map((line) => `        ${line}`)
    .join('\n');
}

/** Spawns a command and resolves with its exit code and combined output. */
function run(command, args, { cwd, env = {}, timeoutMs = 180000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...cleanEnv, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    let output = '';
    let timedOut = false;
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ code, output, timedOut });
    });
  });
}

/** Runs a command and asserts its exit code, the way the docs promise it. */
async function expectExit(expected, command, args, options) {
  const result = await run(command, args, options);
  assert.equal(
    result.code,
    expected,
    `\`${[relativeBin(command), ...args].join(' ')}\` exited ${result.code}, docs say ${expected}.\n${result.output}`,
  );
  return result.output;
}

function relativeBin(command) {
  return command.startsWith(temp ?? '\0') ? relative(temp, command) : command;
}

// A user's machine has no TraceDojo tokens, model keys, or repository paths.
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) =>
      !/^(TRACEDOJO_|OPENAI_|ANTHROPIC_|PYTHONPATH$|VIRTUAL_ENV$|NODE_PATH$|npm_)/.test(
        key,
      ),
  ),
);
cleanEnv.NO_COLOR = '1';
cleanEnv.npm_config_audit = 'false';
cleanEnv.npm_config_fund = 'false';
cleanEnv.npm_config_update_notifier = 'false';

let temp;

async function json(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function packageVersions() {
  const sdk = await json(join(repository, 'packages/sdk/package.json'));
  const launcher = await json(join(repository, 'packages/npx/package.json'));
  const pyproject = await readFile(
    join(repository, 'packages/python/pyproject.toml'),
    'utf8',
  );
  const python = /^version\s*=\s*"([^"]+)"/m.exec(pyproject)?.[1];
  assert.ok(python, 'packages/python/pyproject.toml has no version');
  const init = await readFile(
    join(repository, 'packages/python/src/tracedojo/__init__.py'),
    'utf8',
  );
  const pythonDunder = /^__version__\s*=\s*["']([^"']+)["']/m.exec(init)?.[1];
  return {
    pythonDunder,
    '@tracedojo/sdk': sdk.version,
    tracedojo: launcher.version,
    'tracedojo (PyPI)': python,
    launcherSdkDependency: launcher.dependencies['@tracedojo/sdk'],
  };
}

// ---------------------------------------------------------------------------
// Packing and installing, the way a user gets the packages
// ---------------------------------------------------------------------------

async function packAndInstallJs(versions) {
  const dist = join(temp, 'dist');
  await mkdir(dist, { recursive: true });
  for (const name of ['@tracedojo/sdk', 'tracedojo'])
    await expectExit(
      0,
      'npm',
      ['pack', '--workspace', name, '--pack-destination', dist],
      { cwd: repository, env: { npm_config_loglevel: 'warn' } },
    );
  const sdkTgz = join(dist, `tracedojo-sdk-${versions['@tracedojo/sdk']}.tgz`);
  const launcherTgz = join(dist, `tracedojo-${versions.tracedojo}.tgz`);
  assert.ok(existsSync(sdkTgz) && existsSync(launcherTgz), 'npm pack output missing');

  const project = join(temp, 'js-project');
  await mkdir(project);
  await expectExit(0, 'npm', ['init', '-y'], { cwd: project });
  await expectExit(
    0,
    'npm',
    ['install', '--save-dev', sdkTgz, launcherTgz],
    { cwd: project, env: { npm_config_cache: join(temp, 'npm-cache') } },
  );
  // Prove the install is the packed archives, not a link to the workspace.
  const lock = await json(join(project, 'package-lock.json'));
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!/node_modules\/(?:@tracedojo\/sdk|tracedojo)$/.test(path)) continue;
    assert.ok(!entry.link, `${path} is a link to the workspace, not the packed archive`);
    assert.match(entry.resolved ?? '', /^file:.*\.tgz$/, `${path} did not come from the packed archive`);
  }
  const installed = await json(
    join(project, 'node_modules/@tracedojo/sdk/package.json'),
  );
  assert.equal(installed.version, versions['@tracedojo/sdk']);
  return project;
}

async function buildAndInstallPython() {
  const dist = join(temp, 'py-dist');
  await expectExit(
    0,
    'uv',
    ['build', '--wheel', '--out-dir', dist, join(repository, 'packages/python')],
    { cwd: temp, timeoutMs: 300000 },
  );
  const wheel = (await readdir(dist)).find((file) => file.endsWith('.whl'));
  assert.ok(wheel, 'uv build produced no wheel');
  const venv = join(temp, 'py-venv');
  await expectExit(0, 'uv', ['venv', '--quiet', venv], { cwd: temp });
  const python = join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  await expectExit(
    0,
    'uv',
    ['pip', 'install', '--quiet', '--python', python, join(dist, wheel)],
    { cwd: temp, env: { UV_CACHE_DIR: join(temp, 'uv-cache') } },
  );
  const bin = join(venv, process.platform === 'win32' ? 'Scripts/tracedojo.exe' : 'bin/tracedojo');
  assert.ok(existsSync(bin), 'the wheel did not install a `tracedojo` command');
  // The installed module must be the wheel's copy, not the repository source.
  const where = await expectExit(
    0,
    python,
    ['-I', '-c', 'import tracedojo, pathlib; print(pathlib.Path(tracedojo.__file__).resolve())'],
    { cwd: temp },
  );
  assert.ok(
    where.trim().startsWith(resolve(venv)) || where.includes('site-packages'),
    `Python imported tracedojo from ${where.trim()}, not the installed wheel`,
  );
  return bin;
}

// ---------------------------------------------------------------------------
// CLIs as a newcomer runs them
// ---------------------------------------------------------------------------

function makeClis(jsProject, pythonBin) {
  return {
    // `npx tracedojo@X` runs the launcher package's bin.
    js: {
      label: 'JavaScript',
      command: process.execPath,
      prefix: [join(jsProject, 'node_modules/tracedojo/cli.mjs')],
    },
    python: { label: 'Python', command: pythonBin, prefix: [] },
  };
}

function cli(c, args, cwd, expected) {
  return expectExit(expected, c.command, [...c.prefix, ...args], { cwd });
}

/** Does `tracedojo <sub>` exist? Unknown commands say so and exit 2 in both CLIs. */
const probed = new Map();
async function hasSubcommand(c, subcommand) {
  const key = `${c.label}:${subcommand}`;
  if (probed.has(key)) return probed.get(key);
  const cwd = await mkdtemp(join(temp, 'probe-'));
  const result = await run(c.command, [...c.prefix, subcommand], {
    cwd,
    timeoutMs: 15000,
  });
  const exists = !(
    result.code !== 0 && /unknown command|invalid choice/i.test(result.output)
  );
  probed.set(key, exists);
  return exists;
}

// ---------------------------------------------------------------------------
// 1. Docs: commands and version pins
// ---------------------------------------------------------------------------

async function docsChecks(clis, versions) {
  log('\nDocs: commands and version pins');
  const docs = [];
  for (const doc of NEWCOMER_DOCS)
    docs.push(readDoc(doc, await readFile(join(repository, doc), 'utf8')));

  await check('every documented `tracedojo <subcommand>` exists in its CLI', async () => {
    const missing = [];
    for (const { commands } of docs)
      for (const command of commands) {
        if (await hasSubcommand(clis[command.language], command.subcommand)) continue;
        missing.push(
          `${command.doc}:${command.line}: \`tracedojo ${command.subcommand}\` is shown for the ${clis[command.language].label} CLI, which has no such command.\n    ${command.text}`,
        );
      }
    assert.equal(missing.length, 0, missing.join('\n'));
  });

  await check('every shown `npx tracedojo` is pinned or follows an SDK install', async () => {
    const loose = [];
    for (const { unpinned } of docs)
      for (const u of unpinned)
        loose.push(
          `${u.doc}:${u.line}: unpinned \`npx tracedojo\` with no \`npm install @tracedojo/sdk\` in the same block. Pin it (\`npx tracedojo@${versions.tracedojo}\`) or install the SDK first.\n    ${u.text}`,
        );
    assert.equal(loose.length, 0, loose.join('\n'));
  });

  await check('every version pin in the docs matches the packages', async () => {
    const wrong = [];
    for (const { pins } of docs)
      for (const pin of pins)
        if (pin.version !== versions[pin.package])
          wrong.push(
            `${pin.doc}:${pin.line}: pins ${pin.package}@${pin.version}, but the package is ${versions[pin.package]}.`,
          );
    assert.equal(wrong.length, 0, wrong.join('\n'));
  });

  await check('the tracedojo launcher depends on the current SDK', async () => {
    assert.equal(
      versions.launcherSdkDependency,
      versions['@tracedojo/sdk'],
      `packages/npx depends on @tracedojo/sdk ${versions.launcherSdkDependency}, but the SDK is ${versions['@tracedojo/sdk']}.`,
    );
  });

  await check('every package shares one version number', async () => {
    const values = {
      'packages/sdk/package.json version': versions['@tracedojo/sdk'],
      'packages/npx/package.json version': versions.tracedojo,
      'packages/npx/package.json @tracedojo/sdk dependency': versions.launcherSdkDependency,
      'packages/python/pyproject.toml version': versions['tracedojo (PyPI)'],
      'packages/python/src/tracedojo/__init__.py __version__': versions.pythonDunder,
    };
    if (new Set(Object.values(values)).size === 1) return;
    const listing = Object.entries(values)
      .map(([where, version]) => `  ${where}: ${version}`)
      .join('\n');
    assert.fail(`All packages must share one version number:\n${listing}`);
  });
  return docs;
}

// ---------------------------------------------------------------------------
// 2. Cross-language claims
// ---------------------------------------------------------------------------

async function claimChecks(clis, docs) {
  log('\nDocs: claims about the Python CLI');
  const claims = docs.flatMap((d) => d.claims);
  for (const claim of claims.filter((c) => c.kind === 'python-has'))
    await check(`${claim.doc}:${claim.line} "Python CLI has ${claim.commands.join(', ')}"`, async () => {
      const missing = [];
      for (const command of claim.commands)
        if (!(await hasSubcommand(clis.python, command))) missing.push(command);
      assert.equal(
        missing.length,
        0,
        `${claim.doc}:${claim.line}: the docs say the Python CLI has ${missing.map((m) => `\`${m}\``).join(', ')}, but it does not.`,
      );
    });

  for (const claim of claims.filter((c) => c.kind === 'js-only' && c.commands.length))
    await check(`${claim.doc}:${claim.line} "${claim.commands.join(', ')} … JavaScript only"`, async () => {
      const present = [];
      for (const command of claim.commands)
        if (await hasSubcommand(clis.python, command)) present.push(command);
      assert.equal(
        present.length,
        0,
        `${claim.doc}:${claim.line}: the docs say ${present.map((m) => `\`${m}\``).join(', ')} is JavaScript only, but the Python CLI has it.\n    ${claim.text}`,
      );
    });

  const same = claims.filter((c) => c.kind === 'python-same-as-js');
  if (!same.length) return;
  const where = same.map((c) => `${c.doc}:${c.line}`).join(', ');
  await check(`Python covers the JavaScript newcomer commands (claimed at ${where})`, async () => {
    for (const command of NEWCOMER_COMMANDS)
      assert.ok(await hasSubcommand(clis.js, command), `The JavaScript CLI has no \`${command}\`.`);
    const missing = [];
    for (const command of NEWCOMER_COMMANDS)
      if (!(await hasSubcommand(clis.python, command))) missing.push(command);
    assert.equal(
      missing.length,
      0,
      `${where}: "${same[0].text}", but Python has no ${missing.map((m) => `\`${m}\``).join(', ')}.`,
    );
  });
}

// ---------------------------------------------------------------------------
// 3. The newcomer journey, per language
// ---------------------------------------------------------------------------

/** The demo output the README shows, line by line, from its ```text block. */
async function documentedDemoLines() {
  const readme = await readFile(join(repository, 'README.md'), 'utf8');
  const block = /```sh\s*\nnpx tracedojo@[\w.-]+ demo\s*\n```\s*\n+```text\n([\s\S]*?)```/.exec(readme);
  assert.ok(block, 'README.md no longer shows the demo output after `npx tracedojo@… demo`.');
  return block[1].split('\n').filter((line) => line.trim());
}

async function batchSummary(path) {
  const batch = await json(path);
  return {
    batch,
    control: batch.baseline.status,
    statuses: Object.fromEntries(batch.runs.map((r) => [r.scenario.id, r.status])),
    bookings: Object.fromEntries(
      batch.runs.map((r) => [r.scenario.id, r.finalState?.bookings?.length]),
    ),
  };
}

async function journey(c, versions, demoLines) {
  const python = c === clisRef.python;
  const lang = python ? 'python' : 'js';
  log(`\nJourney: ${c.label} CLI (packed, fresh folder)`);
  const project = join(temp, `${lang}-journey`);
  await mkdir(project);
  let demoOutput = '';
  let demoDir;

  await check(`${c.label}: \`tracedojo demo\` exits 0 and prints the README output`, async () => {
    demoOutput = await cli(c, ['demo'], project, 0);
    for (const line of demoLines)
      assert.ok(demoOutput.includes(line), `demo output is missing the README line:\n  ${line}\n--- output ---\n${demoOutput}`);
    const dirs = (await readdir(join(project, '.tracedojo'))).filter((d) => d.startsWith('demo-'));
    assert.equal(dirs.length, 1, 'demo did not save its reports under .tracedojo/demo-*');
    demoDir = join(project, '.tracedojo', dirs[0]);
    for (const file of ['before.json', 'after.json'])
      assert.ok(existsSync(join(demoDir, file)), `demo did not save ${file}`);
    const before = await batchSummary(join(demoDir, 'before.json'));
    const after = await batchSummary(join(demoDir, 'after.json'));
    assert.equal(before.control, 'passed');
    assert.equal(after.control, 'passed');
    assert.equal(before.batch.runs[0].status, 'failed');
    assert.equal(after.batch.runs[0].status, 'passed');
  });

  await check(`${c.label}: demo points at \`explain\`, not a sign-in`, async () => {
    const pointsAtExplain = /tracedojo(?:@[\w.-]+)? explain \S*before\.json/.test(demoOutput);
    const signIn = /sign[- ]?in/i.test(demoOutput);
    assert.ok(!signIn, `demo tells a newcomer to sign in; the docs say no account is needed.\n${demoOutput}`);
    assert.ok(pointsAtExplain, `demo does not point at \`tracedojo explain …/before.json\`.\n${demoOutput}`);
    if (c.label === 'JavaScript')
      assert.ok(
        new RegExp(`npx tracedojo@${versions.tracedojo.replace(/\./g, '\\.')} explain`).test(demoOutput),
        `JavaScript demo should print a pinned \`npx tracedojo@${versions.tracedojo} explain\`.\n${demoOutput}`,
      );
    for (const [, pin] of demoOutput.matchAll(/tracedojo@([\w.-]+)/g))
      assert.equal(pin, versions.tracedojo, `demo prints tracedojo@${pin}, but the CLI is ${versions.tracedojo}.`);
  });

  await check(`${c.label}: \`tracedojo explain\` reads the demo reports`, async () => {
    assert.ok(demoDir, 'demo did not run');
    const shown = /tracedojo(?:@[\w.-]+)? explain (\S*before\.json)/.exec(demoOutput)?.[1];
    const target = shown ?? relative(project, join(demoDir, 'before.json'));
    const before = await cli(c, ['explain', target], project, 0);
    for (const heading of ['Failed checks:', 'What the agent saw:', 'What changed:'])
      assert.ok(before.includes(heading), `explain before.json has no "${heading}".\n${before}`);
    assert.match(before, /lost-confirmation/);
    const after = await cli(c, ['explain', relative(project, join(demoDir, 'after.json'))], project, 0);
    assert.match(after, /All 2 runs passed: 1 control and 1 fault run\.[\s\S]*What changed:/, `explain after.json should say every run passed and show the fault run.\n${after}`);
  });

  const adapter = python ? 'dojo/adapter.py' : 'dojo/adapter.mjs';
  const testArgs = (out) =>
    python
      ? ['test', '--config', 'dojo/workflow.json', '--adapter', 'dojo/adapter.py', '--out', out]
      : ['test', '--out', out];

  await check(`${c.label}: \`tracedojo init\` creates the booking starter`, async () => {
    const output = await cli(c, ['init'], project, 0);
    assert.match(output, /dojo/);
    for (const file of ['workflow.json', adapter.slice('dojo/'.length), 'README.md'])
      assert.ok(existsSync(join(project, 'dojo', file)), `init did not create dojo/${file}`);
    await cli(c, ['init'], project, 2); // never overwrites
  });

  await check(`${c.label}: \`tracedojo test\` passes the control and five faults (exit 0)`, async () => {
    await cli(c, testArgs('.tracedojo/passing.json'), project, 0);
    const passing = await batchSummary(join(project, '.tracedojo/passing.json'));
    assert.equal(passing.control, 'passed');
    assert.equal(passing.batch.runs.length, 5, 'docs promise five fault scenarios');
    assert.ok(Object.values(passing.statuses).every((s) => s === 'passed'), JSON.stringify(passing.statuses));
  });

  // WORKFLOWS.md step 2: give each retry a new operation key. The Python
  // starter's equivalent line is `"operationKey": operation_key`.
  const [anchor, safe, broken] = python
    ? ['context.call(', '"operationKey": operation_key}', '"operationKey": str(_attempt)}']
    : ["call('reserve_slot'", 'operationKey,', 'operationKey: String(attempt),'];
  const adapterPath = join(project, adapter);
  let original;
  await check(`${c.label}: the documented break makes \`test\` exit 1 with two double bookings`, async () => {
    original = await readFile(adapterPath, 'utf8');
    // "Inside the reserve_slot call": the first `safe` after the call starts.
    const call = original.indexOf(anchor);
    const at = call < 0 ? -1 : original.indexOf(safe, call);
    assert.ok(at >= 0, `${adapter} no longer has \`${safe}\` inside its reserve_slot call, so the documented break step cannot be followed`);
    await writeFile(adapterPath, original.slice(0, at) + broken + original.slice(at + safe.length));
    await cli(c, testArgs('.tracedojo/broken.json'), project, 1);
    const result = await batchSummary(join(project, '.tracedojo/broken.json'));
    assert.equal(result.control, 'passed', 'the control should still pass');
    const failed = Object.entries(result.statuses).filter(([, s]) => s !== 'passed').map(([id]) => id).sort();
    assert.deepEqual(failed, ['lost-confirmation', 'malformed'], `docs say lost confirmation and malformed response fail; got ${JSON.stringify(result.statuses)}`);
    for (const id of failed) assert.equal(result.bookings[id], 2, `${id} should leave two bookings`);
  });

  await check(`${c.label}: restoring the line passes again (exit 0)`, async () => {
    assert.ok(original, 'break step did not run');
    await writeFile(adapterPath, original);
    await cli(c, testArgs('.tracedojo/fixed.json'), project, 0);
  });

  await check(`${c.label}: \`tracedojo compare\` broken → fixed exits 0 with two improvements`, async () => {
    const output = await cli(
      c,
      ['compare', '--base', '.tracedojo/broken.json', '--candidate', '.tracedojo/fixed.json', '--out', '.tracedojo/comparison.json', '--summary', '.tracedojo/comparison.md'],
      project,
      0,
    );
    assert.ok(existsSync(join(project, '.tracedojo/comparison.md')), 'compare wrote no summary');
    const comparison = await json(join(project, '.tracedojo/comparison.json'));
    assert.equal(comparison.status, 'no_regressions', `compare status is ${comparison.status}\n${output}`);
    const byStatus = Object.fromEntries(comparison.scenarios.map((s) => [s.id, s.status]));
    assert.deepEqual(
      byStatus,
      { 'lost-confirmation': 'improved', 'request-timeout': 'unchanged', unavailable: 'unchanged', malformed: 'improved', 'permission-revoked': 'unchanged' },
      'docs say lost confirmation and malformed response improve and the rest are unchanged',
    );
    // A mismatched or missing report is incomplete evidence: exit 3.
    await cli(c, ['compare', '--base', 'missing.json', '--candidate', '.tracedojo/fixed.json', '--out', '.tracedojo/incomplete.json'], project, 3);
  });

  await check(`${c.label}: \`tracedojo --version\` prints the version and exits 0`, async () => {
    const expected = python ? versions['tracedojo (PyPI)'] : versions['@tracedojo/sdk'];
    const result = await run(c.command, [...c.prefix, '--version'], { cwd: project });
    assert.equal(result.code, 0, `--version exited ${result.code}\n${result.output}`);
    assert.ok(result.output.includes(expected), `--version printed "${result.output.trim()}", expected ${expected}`);
  });
}

const clisRef = {};

/**
 * The "Test your MCP server" section, followed with the packed CLI: the demo,
 * a retry check and a scan on the bundled payments server, and `invariants`.
 */
async function serverJourney(c, jsProject) {
  log('\nJourney: test your MCP server (JavaScript CLI, packed)');
  const project = join(temp, 'server-journey');
  await mkdir(project);
  const templates = join(jsProject, 'node_modules/@tracedojo/sdk/templates/server');
  const stateFile = join(project, 'state.json');
  const config = (buggy) => ({
    schemaVersion: 'server/1',
    id: 'payments',
    server: {
      command: ['node', join(templates, 'payments-server.mjs')],
      env: { STATE_FILE: stateFile, ...(buggy ? { BUGGY: '1' } : {}) },
    },
    state: {
      reset: ['node', join(templates, 'state.mjs'), 'reset'],
      probe: ['node', join(templates, 'state.mjs'), 'probe'],
      env: { STATE_FILE: stateFile },
    },
    retry: {
      tools: {
        charge: {
          arguments: { customerId: 'cus_1', amount: 500, currency: 'usd', idempotencyKey: 'order_1' },
        },
      },
    },
  });
  const docs = await readFile(join(repository, 'docs/WORKFLOWS.md'), 'utf8');
  const failLine = 'After one call /charges had 1 item. After a lost reply and a retry it had 2.';

  await check('`tracedojo server demo` exits 0: the buggy server charges twice, the fixed one once', async () => {
    const output = await cli(c, ['server', 'demo'], project, 0);
    assert.ok(output.includes(failLine), output);
    assert.ok(output.includes('0 passed, 2 failed, 0 inconclusive.'), output);
    assert.ok(output.includes('2 passed, 0 failed, 0 inconclusive.'), output);
  });

  await check('`tracedojo webhook demo` exits 0: the buggy app adds credits twice, the fixed one once', async () => {
    const output = await cli(c, ['webhook', 'demo'], project, 0);
    const guide = await readFile(join(repository, 'docs/WEBHOOKS.md'), 'utf8');
    const line = 'Delivered once, /users/*/credits was 100. Sent twice, it was 200.';
    assert.ok(output.includes(line) && guide.includes(line), output);
    assert.ok(output.includes('3 passed, 0 failed, 0 inconclusive.'), output);
  });
  await check('the bundled payments server is where the docs say it is', async () => {
    for (const file of ['payments-server.mjs', 'payments-tools.mjs', 'state.mjs']) {
      assert.ok(docs.includes(file), `docs no longer name ${file}`);
      assert.ok(existsSync(join(templates, file)), `the package does not ship templates/server/${file}`);
    }
  });

  await check('`server retry` exits 1 on a double charge with the documented sentence, and saves --out', async () => {
    assert.ok(docs.includes(failLine), 'docs no longer show the retry failure sentence');
    await writeFile(join(project, 'buggy.json'), JSON.stringify(config(true)));
    const output = await cli(c, ['server', 'retry', 'buggy.json', '--out', '.tracedojo/retry-buggy.json'], project, 1);
    assert.ok(output.includes(failLine), output);
    const report = await json(join(project, '.tracedojo/retry-buggy.json'));
    assert.equal(report.schemaVersion, 'server-report/1');
  });

  await check('`server retry` exits 0 on the fixed server and never overwrites --out', async () => {
    await writeFile(join(project, 'server.json'), JSON.stringify(config(false)));
    const args = ['server', 'retry', 'server.json', '--out', '.tracedojo/retry-report.json'];
    const output = await cli(c, args, project, 0);
    assert.ok(output.includes('2 passed, 0 failed, 0 inconclusive.'), output);
    await cli(c, args, project, 2);
  });

  await check('`server scan -- <command>` needs no config and exits 0 on the fixed server', async () => {
    await run('node', [join(templates, 'state.mjs'), 'reset'], { cwd: project, env: { STATE_FILE: stateFile } });
    const output = await expectExit(
      0,
      c.command,
      [...c.prefix, 'server', 'scan', '--', 'node', join(templates, 'payments-server.mjs')],
      { cwd: project, env: { STATE_FILE: stateFile } },
    );
    assert.match(output, /\d+ passed, 0 failed, 0 inconclusive\./);
    assert.ok(output.includes('Skipped write tools'), output);
  });

  await check('`server scan` with a config exits 1 on the buggy server', async () => {
    const output = await cli(c, ['server', 'scan', 'buggy.json'], project, 1);
    assert.ok(output.includes('read-only tool changed state'), output);
  });

  await check('`"invariants": true` passes the starter and fails the documented break', async () => {
    await cli(c, ['init'], project, 0);
    const workflowPath = join(project, 'dojo/workflow.json');
    const workflow = await json(workflowPath);
    workflow.invariants = true;
    // The docs: drop matches-control where the outcome should differ.
    for (const scenario of workflow.scenarios)
      if (scenario.id === 'permission-revoked') scenario.skipChecks.push('matches-control');
    await writeFile(workflowPath, JSON.stringify(workflow, null, 2));
    const testArgs = (out) => ['test', '--config', 'dojo/workflow.json', '--adapter', 'dojo/adapter.mjs', '--out', out];
    await cli(c, testArgs('.tracedojo/invariants.json'), project, 0);
    const adapterPath = join(project, 'dojo/adapter.mjs');
    const original = await readFile(adapterPath, 'utf8');
    const call = original.indexOf("call('reserve_slot'");
    const at = call < 0 ? -1 : original.indexOf('operationKey,', call);
    assert.ok(at >= 0, 'the starter no longer has `operationKey,` inside its reserve_slot call');
    await writeFile(
      adapterPath,
      original.slice(0, at) + 'operationKey: String(attempt),' + original.slice(at + 'operationKey,'.length),
    );
    const output = await cli(c, testArgs('.tracedojo/invariants-broken.json'), project, 1);
    assert.ok(
      output.includes('The final state differs from the no-fault control: /bookings has 2 items, the control had 1'),
      output,
    );
  });
}

async function main() {
  temp = await mkdtemp(join(tmpdir(), 'tracedojo-journey-'));
  cleanEnv.HOME = join(temp, 'home');
  cleanEnv.USERPROFILE = cleanEnv.HOME;
  cleanEnv.XDG_CONFIG_HOME = join(cleanEnv.HOME, '.config');
  await mkdir(cleanEnv.HOME);
  // npm and uv keep using the runner's caches so CI stays fast.
  cleanEnv.npm_config_cache = process.env.npm_config_cache ?? join(process.env.HOME ?? temp, '.npm');
  if (process.env.UV_CACHE_DIR) cleanEnv.UV_CACHE_DIR = process.env.UV_CACHE_DIR;
  else if (process.env.HOME) cleanEnv.UV_CACHE_DIR = join(process.env.HOME, '.cache', 'uv');
  try {
    const versions = await packageVersions();
    log(`TraceDojo newcomer journey: tracedojo ${versions.tracedojo}, @tracedojo/sdk ${versions['@tracedojo/sdk']}, Python tracedojo ${versions['tracedojo (PyPI)']}`);
    log(`Working in ${temp}`);
    log('\nPacking and installing like a user');
    let jsProject;
    let pythonBin;
    await check('npm pack @tracedojo/sdk + tracedojo, install into an empty project', async () => {
      jsProject = await packAndInstallJs(versions);
    });
    await check('uv build the Python wheel, install into an empty virtualenv', async () => {
      pythonBin = await buildAndInstallPython();
    });
    if (!jsProject || !pythonBin) throw new Error('Could not install the packed artifacts.');
    Object.assign(clisRef, makeClis(jsProject, pythonBin));

    const docs = await docsChecks(clisRef, versions);
    await claimChecks(clisRef, docs);
    const demoLines = await documentedDemoLines();
    await journey(clisRef.js, versions, demoLines);
    await journey(clisRef.python, versions, demoLines);
    await serverJourney(clisRef.js, jsProject);

    log('\nKnown failures');
    await check('every KNOWN_FAILURES entry is still needed', async () => {
      if (strict) return; // strict mode already failed every known failure
      const hit = new Set(knownHits.map((h) => h.id));
      const stale = Object.entries(KNOWN_FAILURES).filter(([id]) => !hit.has(id));
      assert.equal(
        stale.length,
        0,
        stale
          .map(([id, k]) => `KNOWN_FAILURES['${id}'] was not hit this run: it is fixed (${k.finding}). Remove the entry from scripts/journey.mjs so its checks are strict.`)
          .join('\n'),
      );
    });
  } catch (error) {
    failures.push({ name: 'setup', error });
    log(`  FAIL  setup\n${indent(error.stack ?? error.message)}`);
  } finally {
    if (keep) log(`\nKept ${temp}`);
    else await rm(temp, { recursive: true, force: true });
  }

  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  log(`\n${'-'.repeat(72)}`);
  if (knownHits.length) {
    log(`${new Set(knownHits.map((h) => h.id)).size} known failure(s), not failing this run (JOURNEY_STRICT=1 to enforce):`);
    const byId = new Map();
    for (const hit of knownHits) byId.set(hit.id, hit);
    for (const hit of byId.values()) log(`  - ${hit.id}: ${hit.finding}`);
  }
  if (failures.length) {
    log(`Journey FAILED in ${seconds}s: ${failures.length} check(s) failed.`);
    for (const { name } of failures) log(`  - ${name}`);
    log('A newcomer following the docs would hit these. Fix the package or the docs.');
    process.exitCode = 1;
  } else {
    log(`Journey passed in ${seconds}s. A newcomer following the docs gets what they are told.`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [
      `### Newcomer journey: ${failures.length ? 'failed' : 'passed'} in ${seconds}s`,
      '',
      ...failures.map(({ name, error }) => `- ❌ ${name}\n\n  \`\`\`\n${String(error.message).split('\n').slice(0, 12).join('\n')}\n  \`\`\``),
      ...[...new Map(knownHits.map((h) => [h.id, h])).values()].map((h) => `- ⚠️ known failure \`${h.id}\`: ${h.finding}`),
    ];
    await writeFile(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`, { flag: 'a' });
  }
}

await main();
