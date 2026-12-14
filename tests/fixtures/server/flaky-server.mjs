// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
// A legacy stdio server with no dedupe: every successful charge appends a row.
// The second call in one process fails (pool exhausted) before writing, so a
// lost-reply retry is refused and the state looks like one call.
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const file = process.env.STATE_FILE;
let calls = 0;
const send = (body) => process.stdout.write(JSON.stringify(body) + '\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize')
    return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'flaky', version: '1' } } });
  if (m.id === undefined) return;
  if (m.method === 'tools/list')
    return send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'charge', inputSchema: { type: 'object' } }] } });
  if (m.method === 'tools/call') {
    if (++calls > 1) return send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'pool exhausted' } });
    const state = JSON.parse(readFileSync(file, 'utf8'));
    state.charges.push({ amount: 5 });
    writeFileSync(file, JSON.stringify(state));
    return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'ok' }] } });
  }
  send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });
});
