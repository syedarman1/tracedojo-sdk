// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
// send_receipt writes only text, and writes it again on every retry.
// charge_once refuses a repeated key with an isError result.
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const file = process.env.STATE_FILE;
const load = () => JSON.parse(readFileSync(file, 'utf8'));
const save = (state) => writeFileSync(file, JSON.stringify(state));
const send = (body) => process.stdout.write(JSON.stringify(body) + '\n');
const text = (value, isError) => ({ content: [{ type: 'text', text: value }], ...(isError ? { isError: true } : {}) });
const tools = [
  { name: 'send_receipt', inputSchema: { type: 'object', properties: { order: { type: 'string' } }, required: ['order'] } },
  { name: 'charge_once', inputSchema: { type: 'object', properties: { amount: { type: 'integer' }, key: { type: 'string' } }, required: ['amount', 'key'] } },
];
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  const result = (value) => send({ jsonrpc: '2.0', id: m.id, result: value });
  if (m.method === 'initialize')
    return result({ protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'text', version: '1' } });
  if (m.method === 'tools/list') return result({ tools });
  if (m.method === 'tools/call') {
    const args = m.params.arguments ?? {};
    const state = load();
    if (m.params.name === 'send_receipt') {
      state.orders = { ...state.orders, [args.order]: { status: 'paid' } };
      state.emails = `${state.emails ?? ''}receipt;`;
      save(state);
      return result(text('sent'));
    }
    if (m.params.name === 'charge_once') {
      state.keys ??= [];
      if (state.keys.includes(args.key)) return result(text('duplicate request', true));
      state.keys.push(args.key);
      state.total = (state.total ?? 0) + args.amount;
      save(state);
      return result(text('charged'));
    }
  }
  send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });
});
