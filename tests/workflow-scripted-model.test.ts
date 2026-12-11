import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  applyModelEnv,
  loadModelScript,
  runWorkflow,
  startScriptedModel,
  type WorkflowAdapter,
} from '../packages/sdk/src/index.js';

const cli = resolve('packages/sdk/dist/cli.js');
const fixtures = resolve('tests/fixtures/scripted-model');
// Recorded on main before the scripted model existed: configs without
// `model` must keep matching their existing baselines.
const FINGERPRINT = 'b87e9b5888e4a72742aef7e7b503e6a46de84b3882e7ebabdece0e21d268f37e';

const workflow = async () => JSON.parse(await readFile(join(fixtures, 'workflow.json'), 'utf8'));
const adapter = async () =>
  (await import(join(fixtures, 'adapter.mjs'))) as WorkflowAdapter & {
    mode: { skipModel: boolean };
  };

test('fingerprint of a workflow without model is unchanged', async () => {
  const model = await startScriptedModel(await loadModelScript(join(fixtures, 'model-script.json')));
  try {
    const batch = await runWorkflow({ ...(await workflow()), model: { script: 'model-script.json' } }, await adapter(), { model });
    assert.equal(batch.baseline.suiteFingerprint, FINGERPRINT);
  } finally {
    await model.close();
  }
});

test('runWorkflow without a started model rejects a workflow that asks for one', async () => {
  await assert.rejects(
    runWorkflow({ ...(await workflow()), model: { script: 'model-script.json' } }, await adapter()),
    /Start the scripted model with startScriptedModel, or run this suite with tracedojo test\./,
  );
});

test('labels every report and sets context.modelUrl', async () => {
  const model = await startScriptedModel(await loadModelScript(join(fixtures, 'model-script.json')));
  try {
    const batch = await runWorkflow({ ...(await workflow()), model: { script: 'model-script.json' } }, await adapter(), { model });
    assert.equal(batch.baseline.status, 'passed');
    assert.equal(batch.runs.length, 1);
    for (const report of [batch.baseline, ...batch.runs]) {
      assert.deepEqual(report.execution?.model, { source: 'scripted', scriptSha256: model.sha256 });
    }
    assert.equal(batch.runs[0]!.status, 'passed');
    assert.equal(batch.runs[0]!.completion?.message, 'Booked booking_1.');
  } finally {
    await model.close();
  }
});

test('reports without a scripted model carry no model label', async () => {
  const live = await adapter();
  live.mode.skipModel = true;
  try {
    const batch = await runWorkflow(await workflow(), live);
    assert.equal(batch.baseline.execution?.model, undefined);
  } finally {
    live.mode.skipModel = false;
  }
});

test('marks a completed trial that never called the model as model_unused / inconclusive', async () => {
  const model = await startScriptedModel(await loadModelScript(join(fixtures, 'model-script.json')));
  const skipping = await adapter();
  skipping.mode.skipModel = true;
  try {
    const batch = await runWorkflow({ ...(await workflow()), model: { script: 'model-script.json' } }, skipping, { model });
    assert.equal(batch.baseline.status, 'inconclusive');
    assert.equal(batch.baseline.issue, 'model_unused');
    assert.ok(
      batch.baseline.events.some((event) =>
        event.detail.includes('The agent never called the scripted model.'),
      ),
    );
  } finally {
    skipping.mode.skipModel = false;
    await model.close();
  }
});

test('keeps agent_error for an agent that throws before calling the model', async () => {
  const model = await startScriptedModel(await loadModelScript(join(fixtures, 'model-script.json')));
  const base = await adapter();
  const throwing: WorkflowAdapter = {
    tools: base.tools,
    createAgent: () => ({
      id: 'thrower',
      version: '1',
      run: async () => {
        throw new Error('boom');
      },
    }),
  };
  try {
    const batch = await runWorkflow({ ...(await workflow()), model: { script: 'model-script.json' } }, throwing, { model });
    assert.equal(batch.baseline.issue, 'agent_error');
  } finally {
    await model.close();
  }
});

test('applyModelEnv overrides base URLs, sets placeholder keys only where unset, and restores', () => {
  const keys = ['OPENAI_BASE_URL', 'OPENAI_API_BASE', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    process.env.OPENAI_BASE_URL = 'http://127.0.0.1:9/v1';
    delete process.env.ANTHROPIC_BASE_URL;
    process.env.OPENAI_API_BASE = 'https://gateway.example/v1';
    process.env.OPENAI_API_KEY = 'mine';
    delete process.env.ANTHROPIC_API_KEY;
    const restore = applyModelEnv({ url: 'http://127.0.0.1:5555' });
    assert.equal(process.env.OPENAI_BASE_URL, 'http://127.0.0.1:5555/v1');
    assert.equal(process.env.OPENAI_API_BASE, 'http://127.0.0.1:5555/v1');
    assert.equal(process.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:5555');
    assert.equal(process.env.OPENAI_API_KEY, 'mine');
    assert.equal(process.env.ANTHROPIC_API_KEY, 'tracedojo-scripted-model');
    restore();
    assert.equal(process.env.OPENAI_BASE_URL, 'http://127.0.0.1:9/v1');
    assert.equal(process.env.OPENAI_API_BASE, 'https://gateway.example/v1');
    assert.equal(process.env.ANTHROPIC_BASE_URL, undefined);
    assert.equal(process.env.OPENAI_API_KEY, 'mine');
    assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
  } finally {
    for (const key of keys)
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
  }
});

async function cliSuite(workflowExtra: object) {
  const dir = await mkdtemp(join(tmpdir(), 'tracedojo-scripted-'));
  await cp(fixtures, dir, { recursive: true });
  const config = { ...(await workflow()), ...workflowExtra };
  const { writeFile } = await import('node:fs/promises');
  await writeFile(join(dir, 'workflow.json'), JSON.stringify(config));
  return dir;
}

test('tracedojo test overrides an existing OPENAI_BASE_URL and sets a placeholder key', async () => {
  const dir = await cliSuite({ model: { script: 'model-script.json' } });
  try {
    const env = { ...process.env, OPENAI_BASE_URL: 'http://127.0.0.1:9/v1' };
    delete env.OPENAI_API_KEY;
    const run = spawnSync(
      process.execPath,
      [cli, 'test', '--config', join(dir, 'workflow.json'), '--adapter', join(dir, 'adapter.mjs'), '--out', join(dir, 'r.json')],
      { encoding: 'utf8', env, cwd: dir },
    );
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const batch = JSON.parse(await readFile(join(dir, 'r.json'), 'utf8'));
    const output = batch.runs[0].completion.output;
    assert.match(output.base, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    assert.notEqual(output.base, 'http://127.0.0.1:9/v1');
    assert.equal(output.key, 'tracedojo-scripted-model');
    assert.equal(batch.runs[0].execution.model.source, 'scripted');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('tracedojo test with a missing script exits 2 naming the file', async () => {
  const dir = await cliSuite({ model: { script: 'missing-script.json' } });
  try {
    const run = spawnSync(
      process.execPath,
      [cli, 'test', '--config', join(dir, 'workflow.json'), '--adapter', join(dir, 'adapter.mjs'), '--out', join(dir, 'r.json')],
      { encoding: 'utf8' },
    );
    assert.equal(run.status, 2);
    assert.match(run.stderr, /missing-script\.json/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a matrix written to another folder still finds the model script', async () => {
  const dir = await cliSuite({ model: { script: 'model-script.json' } });
  try {
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', cwd: dir });
    const generated = run('matrix', '--config', 'workflow.json', '--adapter', 'adapter.mjs', '--out', 'elsewhere/matrix.json', '--faults', 'timeout_after');
    assert.equal(generated.status, 0, generated.stderr);
    const matrix = JSON.parse(await readFile(join(dir, 'elsewhere', 'matrix.json'), 'utf8'));
    assert.equal(matrix.suites[0].workflow.model.script, '../model-script.json');
    const tested = run('test-matrix', 'elsewhere/matrix.json', '--adapter', 'adapter.mjs', '--out', 'reports');
    assert.equal(tested.status, 0, tested.stdout + tested.stderr);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('test-matrix starts the scripted model named by the matrix suites', async () => {
  const dir = await cliSuite({ model: { script: 'model-script.json' } });
  try {
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', cwd: dir });
    const generated = run('matrix', '--config', 'workflow.json', '--adapter', 'adapter.mjs', '--out', 'matrix.json', '--faults', 'timeout_after');
    assert.equal(generated.status, 0, generated.stderr);
    const tested = run('test-matrix', 'matrix.json', '--adapter', 'adapter.mjs', '--out', 'reports');
    assert.equal(tested.status, 0, tested.stdout + tested.stderr);
    const index = JSON.parse(await readFile(join(dir, 'reports', 'index.json'), 'utf8'));
    const report = JSON.parse(await readFile(join(dir, 'reports', index.suites[0].report), 'utf8'));
    assert.equal(report.baseline.execution.model.source, 'scripted');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
