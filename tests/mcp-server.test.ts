// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const cli = resolve('packages/sdk/dist/cli.js');

/** Starts `tracedojo mcp` in a fresh starter repository. */
async function server() {
  const cwd = await mkdtemp(join(tmpdir(), 'dojo-mcp-server-'));
  const init = spawnSync(process.execPath, [cli, 'init'], { cwd, encoding: 'utf8' });
  assert.equal(init.status, 0, `init failed: ${init.stderr}`);
  const child = spawn(process.execPath, [cli, 'mcp'], {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines: string[] = [];
  const waiters = new Map<number, (message: Record<string, unknown>) => void>();
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      lines.push(line);
      const message = JSON.parse(line);
      waiters.get(message.id)?.(message);
    }
  });
  let next = 1;
  const request = (method: string, params: unknown = {}) =>
    new Promise<Record<string, unknown>>((done) => {
      const id = next++;
      waiters.set(id, done);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise((done) => child.once('close', done));
      child.stdin.end();
      await closed;
    }
    await rm(cwd, { recursive: true, force: true });
  };
  const notify = (method: string, params: unknown = {}) =>
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  return { cwd, child, lines, request, notify, close };
}

test('initializes and lists five tools', async () => {
  const s = await server();
  try {
    const init = await s.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    const result = init.result as Record<string, any>;
    assert.equal(result.protocolVersion, '2025-06-18');
    assert.deepEqual(result.capabilities, { tools: {} });
    assert.equal(result.serverInfo.name, 'tracedojo');
    assert.match(result.serverInfo.version, /^\d+\.\d+\.\d+/);
    const list = (await s.request('tools/list')).result as { tools: { name: string }[] };
    assert.deepEqual(
      list.tools.map((t) => t.name),
      ['list_scenarios', 'run_tests', 'explain_failure', 'compare', 'scenario_history'],
    );
  } finally {
    await s.close();
  }
});

test('unsupported protocol version falls back to 2025-06-18', async () => {
  const s = await server();
  try {
    const init = await s.request('initialize', { protocolVersion: '1999-01-01' });
    assert.equal((init.result as any).protocolVersion, '2025-06-18');
  } finally {
    await s.close();
  }
});

test('calls list_scenarios', async () => {
  const s = await server();
  try {
    const call = await s.request('tools/call', { name: 'list_scenarios', arguments: {} });
    const result = call.result as { content: { type: string; text: string }[]; isError: boolean };
    assert.equal(result.isError, false);
    assert.equal(result.content[0]!.type, 'text');
    assert.match(result.content[0]!.text, /lost-confirmation/);
  } finally {
    await s.close();
  }
});

test('adapter console output does not corrupt the protocol', async () => {
  const s = await server();
  try {
    const path = join(s.cwd, 'dojo/adapter.mjs');
    await writeFile(path, `console.log('noise');\n${await readFile(path, 'utf8')}`);
    const call = await s.request('tools/call', {
      name: 'run_tests',
      arguments: { scenarios: ['lost-confirmation'] },
    });
    assert.equal((call.result as any).isError, false);
    assert.ok(s.lines.length >= 1);
    for (const line of s.lines) assert.equal(JSON.parse(line).jsonrpc, '2.0');
  } finally {
    await s.close();
  }
});

test('unknown method returns -32601 and unknown tool -32602', async () => {
  const s = await server();
  try {
    assert.equal(((await s.request('nope')).error as any).code, -32601);
    const call = await s.request('tools/call', { name: 'nope', arguments: {} });
    assert.equal((call.error as any).code, -32602);
    assert.deepEqual((await s.request('ping')).result, {});
  } finally {
    await s.close();
  }
});

/** Makes the adapter record its process id, then hang while loading. */
async function hangAdapter(cwd: string) {
  const path = join(cwd, 'dojo/adapter.mjs');
  await writeFile(
    path,
    `import { writeFileSync } from 'node:fs';\nwriteFileSync('child.pid', String(process.pid));\nawait new Promise((r) => setTimeout(r, 60000));\n${await readFile(path, 'utf8')}`,
  );
}

async function childPid(cwd: string) {
  for (let i = 0; i < 100; i++) {
    const text = await readFile(join(cwd, 'child.pid'), 'utf8').catch(() => '');
    if (text) return Number(text);
    await sleep(100);
  }
  throw new Error('the test run never started');
}

async function gone(pid: number) {
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await sleep(100);
  }
  return false;
}

test('a cancelled call gets no reply and its run stops', async () => {
  const s = await server();
  try {
    await hangAdapter(s.cwd);
    void s.request('tools/call', { name: 'run_tests', arguments: {} });
    const pid = await childPid(s.cwd);
    s.notify('notifications/cancelled', { requestId: 1, reason: 'test' });
    assert.ok(await gone(pid), 'test run still alive after cancel');
    await s.request('ping');
    assert.ok(s.lines.every((line) => JSON.parse(line).id !== 1));
  } finally {
    await s.close();
  }
});

test('stopping the server stops its test run', async () => {
  const s = await server();
  try {
    await hangAdapter(s.cwd);
    void s.request('tools/call', { name: 'run_tests', arguments: {} });
    const pid = await childPid(s.cwd);
    const exited = new Promise((done) => s.child.once('close', done));
    s.child.kill('SIGTERM');
    await exited;
    assert.ok(await gone(pid), 'test run outlived the server');
  } finally {
    await s.close();
  }
});
