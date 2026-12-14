// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
// The payments app as a modern-era MCP server (2026-07-28): no initialize, no
// sessions, server/discover, protocol version in every request's _meta,
// resultType on every result. stdio by default; `--http PORT` for HTTP.
import { callTool, tools } from './payments-tools.mjs';
import { serve } from './serve.mjs';

const VERSION = '2026-07-28';
// charge mirrors customerId into an Mcp-Param-Customer header over HTTP, as
// 2026-07-28 allows with x-mcp-header. The server checks the header matches.
const modernTools = tools.map((tool) =>
  tool.name === 'charge'
    ? {
        ...tool,
        inputSchema: {
          ...tool.inputSchema,
          properties: {
            ...tool.inputSchema.properties,
            customerId: { ...tool.inputSchema.properties.customerId, 'x-mcp-header': 'Customer' },
          },
        },
      }
    : tool,
);
const decode = (value) => {
  const match = /^=\?base64\?(.*)\?=$/.exec(value ?? '');
  return match ? Buffer.from(match[1], 'base64').toString('utf8') : value;
};
/** True when every x-mcp-header parameter of the called tool matches its Mcp-Param header. */
function paramHeadersMatch(name, args, headers) {
  const tool = modernTools.find((t) => t.name === name);
  for (const [key, schema] of Object.entries(tool?.inputSchema.properties ?? {})) {
    const header = schema['x-mcp-header'];
    if (!header) continue;
    const sent = headers[`mcp-param-${header.toLowerCase()}`];
    const value = args?.[key];
    if (value === undefined || value === null) {
      if (sent !== undefined) return false;
    } else if (decode(sent) !== String(value)) return false;
  }
  return true;
}
const META = 'io.modelcontextprotocol/';
const serverInfo = { [`${META}serverInfo`]: { name: 'payments', version: '1.0.0' } };
const rpc = (id, result) => ({
  body: { jsonrpc: '2.0', id, result: { resultType: 'complete', ...result, _meta: serverInfo } },
});
const error = (id, code, message, status, data) => ({
  status,
  body: { jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } },
});

serve(async (message, http) => {
  const { id, method, params } = message;
  if (http && http.method !== 'POST') return { status: 405 };
  if (id === undefined) return {};
  const version = params?._meta?.[`${META}protocolVersion`];
  if (http) {
    const header = (name) => http.headers[name];
    const name = params?.name ?? params?.uri;
    if (
      header('mcp-protocol-version') !== version ||
      header('mcp-method') !== method ||
      (['tools/call', 'resources/read', 'prompts/get'].includes(method) && header('mcp-name') !== name) ||
      (method === 'tools/call' && !paramHeadersMatch(params?.name, params?.arguments, http.headers))
    )
      return error(id, -32020, 'Header mismatch', 400);
  }
  if (version !== VERSION)
    return error(id, -32022, 'Unsupported protocol version', http && 400, {
      supported: [VERSION],
      requested: version ?? null,
    });
  if (method === 'server/discover')
    return rpc(id, {
      supportedVersions: [VERSION],
      capabilities: { tools: {} },
      ttlMs: 60000,
      cacheScope: 'public',
    });
  if (method === 'tools/list')
    return rpc(id, { tools: modernTools, ttlMs: 60000, cacheScope: 'public' });
  if (method === 'tools/call') {
    const result = await callTool(params?.name, params?.arguments);
    return result
      ? rpc(id, result)
      : error(id, -32602, `Unknown tool: ${params?.name}`, http && 400);
  }
  return error(id, -32601, 'Method not found', http && 404);
});
