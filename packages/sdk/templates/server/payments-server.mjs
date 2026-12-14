// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
// The payments app as a legacy-era MCP server (initialize handshake, 2025-11-25).
// stdio by default; `--http PORT` serves Streamable HTTP with sessions.
import { randomUUID } from 'node:crypto';
import { callTool, tools } from './payments-tools.mjs';
import { serve } from './serve.mjs';

const VERSION = '2025-11-25';
const sessions = new Set();
const rpc = (id, result) => ({ body: { jsonrpc: '2.0', id, result } });
const error = (id, code, message, status) => ({
  status,
  body: { jsonrpc: '2.0', id, error: { code, message } },
});

serve(async (message, http) => {
  const { id, method, params } = message;
  if (method === 'initialize') {
    const session = randomUUID();
    sessions.add(session);
    return {
      ...rpc(id, {
        protocolVersion: VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'payments', version: '1.0.0' },
      }),
      headers: http ? { 'mcp-session-id': session } : {},
    };
  }
  if (http) {
    const session = http.headers['mcp-session-id'];
    if (http.method === 'DELETE') {
      sessions.delete(session);
      return { status: 200 };
    }
    if (!sessions.has(session))
      return error(null, -32000, 'Bad Request: No valid session ID provided', 400);
  }
  if (id === undefined) return {};
  if (method === 'ping') return rpc(id, {});
  if (method === 'tools/list') return rpc(id, { tools });
  if (method === 'tools/call') {
    const result = await callTool(params?.name, params?.arguments);
    return result ? rpc(id, result) : error(id, -32602, `Unknown tool: ${params?.name}`);
  }
  return error(id, -32601, 'Method not found');
});
