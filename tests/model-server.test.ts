import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  loadModelScript,
  parseModelScript,
  scriptSha256,
  startScriptedModel,
} from '../packages/sdk/src/index.js';

const cli = resolve('packages/sdk/dist/cli.js');
const script = {
  schemaVersion: 'model-script/1',
  steps: [{ id: 'book', tool: 'reserve_slot', args: {} }],
  reply: { completed: 'Done.', blocked: 'Blocked: ${error}' },
};
const post = (url: string, body: unknown) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

test('serves all three protocols and counts requests', async () => {
  const model = await startScriptedModel(parseModelScript(script));
  try {
    assert.match(model.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(model.sha256, scriptSha256(parseModelScript(script)));
    const chat = await post(`${model.url}/v1/chat/completions`, {
      model: 'm',
      messages: [{ role: 'user', content: 'go' }],
      tools: [{ type: 'function', function: { name: 'reserve_slot' } }],
    });
    assert.equal(
      (await chat.json()).choices[0].message.tool_calls[0].function.name,
      'reserve_slot',
    );
    const responses = await post(`${model.url}/v1/responses`, {
      model: 'm',
      input: 'go',
      tools: [{ type: 'function', name: 'reserve_slot' }],
    });
    assert.equal((await responses.json()).output[0].name, 'reserve_slot');
    const messages = await post(`${model.url}/v1/messages`, {
      model: 'm',
      max_tokens: 10,
      messages: [{ role: 'user', content: 'go' }],
      tools: [{ name: 'reserve_slot', input_schema: {} }],
    });
    assert.equal((await messages.json()).content[0].name, 'reserve_slot');
    assert.equal(model.requests(), 3);
  } finally {
    await model.close();
  }
});

test("answers unknown paths with 404 and bad JSON with 400 in the provider's error shape", async () => {
  const model = await startScriptedModel(parseModelScript(script));
  try {
    const missing = await post(`${model.url}/v1/embeddings`, {});
    assert.equal(missing.status, 404);
    assert.ok((await missing.json()).error.message);
    const bad = await post(`${model.url}/v1/messages`, '{not json');
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).type, 'error');
    assert.equal(model.requests(), 0);
  } finally {
    await model.close();
  }
});

test('loadModelScript names the file when it is missing or invalid', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tracedojo-script-'));
  await assert.rejects(loadModelScript(join(dir, 'nope.json')), /nope\.json/);
  await writeFile(join(dir, 'bad.json'), JSON.stringify({ ...script, retries: 9 }));
  await assert.rejects(loadModelScript(join(dir, 'bad.json')), /bad\.json.*retries/);
});

test('model-stub prints both base URLs and stops on SIGTERM', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tracedojo-stub-'));
  await writeFile(join(dir, 'script.json'), JSON.stringify(script));
  const child = spawn(process.execPath, [cli, 'model-stub', '--script', join(dir, 'script.json')], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  await new Promise<void>((done, fail) => {
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.includes('ANTHROPIC_BASE_URL=')) done();
    });
    child.on('exit', () => fail(new Error(`exited early: ${out}`)));
  });
  const openai = /OPENAI_BASE_URL=(http:\/\/127\.0\.0\.1:\d+)\/v1/.exec(out);
  assert.ok(openai, out);
  assert.match(out, new RegExp(`ANTHROPIC_BASE_URL=${openai[1]}\\n`));
  const reply = await post(`${openai[1]}/v1/chat/completions`, { model: 'm', messages: [] });
  assert.equal(reply.status, 200);
  const exited = new Promise<number | null>((done) => child.on('exit', (code) => done(code)));
  child.kill('SIGTERM');
  assert.equal(await exited, 0);
});

test('model-stub with a missing or invalid script exits 2 naming the file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tracedojo-stub-'));
  const missing = spawnSync(process.execPath, [cli, 'model-stub', '--script', join(dir, 'x.json')], {
    encoding: 'utf8',
  });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /x\.json/);
  const none = spawnSync(process.execPath, [cli, 'model-stub'], { encoding: 'utf8' });
  assert.equal(none.status, 2);
  assert.match(none.stderr, /--script/);
});
