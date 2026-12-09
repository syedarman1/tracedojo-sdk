// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const cli = resolve('packages/sdk/dist/cli.js');

/** Starts `tracedojo mcp` in a fresh starter repository. */
async function server() {
  const cwd = await mkdtemp(join(tmpdir(), 'dojo-mcp-server-'));
  assert.equal(spawnSync(process.execPath, [cli, 'init'], { cwd }).status, 0);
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
    child.stdin.end();
    await new Promise((done) => child.once('close', done));
    await rm(cwd, { recursive: true, force: true });
  };
  return { cwd, lines, request, close };
}

test('initializes and lists four tools', async () => {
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
      ['list_scenarios', 'run_tests', 'explain_failure', 'compare'],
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
