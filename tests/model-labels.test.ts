import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  loadModelScript,
  runWorkflow,
  startScriptedModel,
  type WorkflowAdapter,
  type WorkflowBatch,
} from '../packages/sdk/src/index.js';
import {
  compareWorkflowBatches,
  comparisonExitCode,
  comparisonSummary,
} from '../packages/sdk/src/compare.js';
import { explainFailures } from '../packages/sdk/src/mcp/explain.js';
import { workflowSummary } from '../packages/sdk/src/summary.js';
import { uploadWorkflowReports } from '../packages/sdk/src/upload.js';

const LABEL =
  "Model: scripted stand-in. This tests your agent's code, not a real model's judgment.";
const NOTE =
  'Baseline and candidate used different models; differences may come from the model, not the agent.';
const UNUSED =
  'The agent never called the scripted model. Point its model client at OPENAI_BASE_URL or ANTHROPIC_BASE_URL.';
const cli = resolve('packages/sdk/dist/cli.js');
const fixtures = resolve('tests/fixtures/scripted-model');
const count = (text: string, part: string) => text.split(part).length - 1;

const workflow = JSON.parse(await readFile(join(fixtures, 'workflow.json'), 'utf8'));
const adapter = (await import(join(fixtures, 'adapter.mjs'))) as WorkflowAdapter & {
  mode: { skipModel: boolean };
};
const script = await loadModelScript(join(fixtures, 'model-script.json'));

async function scripted(reply = script.reply, skipModel = false): Promise<WorkflowBatch> {
  const model = await startScriptedModel({ ...script, reply });
  adapter.mode.skipModel = skipModel;
  try {
    return await runWorkflow({ ...workflow, model: { script: 'model-script.json' } }, adapter, { model });
  } finally {
    adapter.mode.skipModel = false;
    await model.close();
  }
}

async function live(): Promise<WorkflowBatch> {
  // Stands in for a run against a real model: same suite, no scripted label.
  const model = await startScriptedModel(script);
  try {
    const batch = await runWorkflow({ ...workflow, model: { script: 'model-script.json' } }, adapter, { model });
    for (const report of [batch.baseline, ...batch.runs]) delete report.execution!.model;
    return batch;
  } finally {
    await model.close();
  }
}

test('summary and terminal output include the label line for scripted batches only', async () => {
  assert.equal(count(workflowSummary(await scripted()), LABEL), 1);
  assert.equal(count(workflowSummary(await live()), LABEL), 0);
  const run = (config: string, adapterPath: string) =>
    spawnSync(process.execPath, [cli, 'test', '--config', config, '--adapter', adapterPath, '--out', join(tmpdir(), `tracedojo-labels-${process.pid}-${Math.random()}.json`)], { encoding: 'utf8' });
  const withModel = run(join(fixtures, 'workflow-scripted.json'), join(fixtures, 'adapter.mjs'));
  assert.equal(withModel.status, 0, withModel.stderr);
  assert.equal(count(withModel.stdout, LABEL), 1);
  const without = run(resolve('packages/sdk/templates/workflow.json'), resolve('packages/sdk/templates/adapter.mjs'));
  assert.equal(count(without.stdout, LABEL), 0);
});

test('terminal output says why a trial that skipped the model is inconclusive', () => {
  const run = spawnSync(
    process.execPath,
    [cli, 'test', '--config', join(fixtures, 'workflow-scripted.json'), '--adapter', join(fixtures, 'adapter.mjs'), '--out', join(tmpdir(), `tracedojo-unused-${process.pid}-${Math.random()}.json`)],
    { encoding: 'utf8', env: { ...process.env, TRACEDOJO_TEST_SKIP_MODEL: '1' } },
  );
  assert.equal(run.status, 3, run.stdout + run.stderr);
  assert.match(run.stdout, /Control attempt 1: inconclusive\n  The agent never called the scripted model\./);
  assert.equal(count(run.stdout, UNUSED), 3);
});

test('explain prints the label and the unused-model message', async () => {
  const unused = explainFailures(await scripted(script.reply, true));
  assert.equal(count(unused, LABEL), 1);
  assert.match(unused, new RegExp(UNUSED.replace(/[.]/g, '\\.')));
  assert.equal(count(explainFailures(await scripted()), LABEL), 1);
  assert.equal(count(explainFailures(await live()), LABEL), 0);
});

test('compare adds the note for scripted vs live, not for live vs live or same script', async () => {
  const [a, b, c, other] = [await scripted(), await scripted(), await live(), await scripted({ ...script.reply, completed: 'Booked ${steps.book.result.data.id} again.' })];
  assert.ok(compareWorkflowBatches(a, c).reason.includes(NOTE));
  assert.ok(compareWorkflowBatches(c, a).reason.includes(NOTE));
  assert.ok(compareWorkflowBatches(a, other).reason.includes(NOTE));
  assert.ok(comparisonSummary(compareWorkflowBatches(a, c)).includes(NOTE));
  assert.ok(!compareWorkflowBatches(a, b).reason.includes(NOTE));
  assert.ok(!compareWorkflowBatches(c, await live()).reason.includes(NOTE));
});

test('compare verdict and exit code are unchanged by the note', async () => {
  const mixed = compareWorkflowBatches(await scripted(), await live());
  const same = compareWorkflowBatches(await live(), await live());
  assert.equal(mixed.status, same.status);
  assert.equal(comparisonExitCode(mixed), comparisonExitCode(same));
});

test('upload of a scripted report rejected with 400 says the server may not support scripted reports yet and to upgrade', async () => {
  const destination = {
    url: 'https://tracedojo.example',
    project: '11111111-1111-4111-8111-111111111111',
    token: `td_upload_${'a'.repeat(64)}`,
  };
  const reject: typeof fetch = async () => Response.json({ error: 'bad' }, { status: 400 });
  await assert.rejects(
    uploadWorkflowReports(await scripted(), destination, reject),
    (error: Error) =>
      /does not support scripted-model reports yet/.test(error.message) &&
      /[Uu]pgrade/.test(error.message),
  );
  await assert.rejects(
    uploadWorkflowReports(await live(), destination, reject),
    /Check your project, token, or quota/,
  );
});
