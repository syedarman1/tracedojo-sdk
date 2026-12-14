// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
// Validates the email format and nothing else: any limit is accepted.
// READ_ONLY=0 leaves out the readOnlyHint annotation, so the tool counts as a write.
import { createInterface } from 'node:readline';
const send = (b) => process.stdout.write(JSON.stringify(b) + '\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'lax', version: '1' } } });
  if (m.id === undefined) return;
  if (m.method === 'tools/list') return send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'lookup', ...(process.env.READ_ONLY === '0' ? {} : { annotations: { readOnlyHint: true } }), inputSchema: { type: 'object', properties: { email: { type: 'string', format: 'email' }, limit: { type: 'integer', minimum: 1, maximum: 10 } }, required: ['email', 'limit'] } }] } });
  if (m.method === 'tools/call') {
    const a = m.params.arguments ?? {};
    if (m.params.name !== 'lookup') return send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown tool' } });
    if (typeof a.email !== 'string' || !a.email.includes('@')) return send({ jsonrpc: '2.0', id: m.id, result: { isError: true, content: [{ type: 'text', text: 'bad email' }] } });
    return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'rows: ' + a.limit }] } });
  }
  send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'nf' } });
});
