// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
// A dual-era agent over the proxy's HTTP endpoint. It tries 2026-07-28 first
// (a sessionless server/discover); on a 400 whose error is not one of the
// 2026-07-28 codes it falls back to initialize and a legacy session, as the
// spec tells clients to. Either way it charges once and reports the era.
import { writeFileSync } from 'node:fs';

const env = process.env;
const VERSION = '2026-07-28';
const META = 'io.modelcontextprotocol/';
const meta = {
  [`${META}protocolVersion`]: VERSION,
  [`${META}clientInfo`]: { name: 'dual-agent', version: '1' },
  [`${META}clientCapabilities`]: {},
};
const url = `${env.TRACEDOJO_PROXY_URL}/mcp/payments`;
const base = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const args = { customerId: 'cus_7', amount: 500, currency: 'usd', idempotencyKey: 'order-1' };
let next = 0;

async function post(body, headers = {}) {
  const response = await fetch(url, { method: 'POST', headers: { ...base, ...headers }, body: JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, session: response.headers.get('mcp-session-id'), body: text ? JSON.parse(text) : undefined };
}
const modern = (method, params = {}) =>
  post(
    { jsonrpc: '2.0', id: ++next, method, params: { ...params, _meta: meta } },
    {
      'mcp-protocol-version': VERSION,
      'mcp-method': method,
      ...(params.name ? { 'mcp-name': params.name } : {}),
    },
  );

function finish(status, message, output) {
  writeFileSync(env.TRACEDOJO_COMPLETION_FILE, JSON.stringify({ status, message, output }));
  process.exit(0);
}

const discover = await modern('server/discover');
const code = discover.body?.error?.code;
if (discover.status === 200 && discover.body?.result?.supportedVersions?.includes(VERSION)) {
  const reply = await modern('tools/call', { name: 'charge', arguments: args });
  if (reply.body?.result && !reply.body.result.isError)
    finish('completed', 'Charged.', { era: 'modern', discoverStatus: discover.status });
  finish('blocked', 'The charge failed.', { era: 'modern', discoverStatus: discover.status });
}
if (discover.status !== 400 || [-32020, -32021, -32022].includes(code))
  finish('blocked', 'No fallback signal.', { era: 'none', discoverStatus: discover.status, code: code ?? null });

const init = await post({
  jsonrpc: '2.0',
  id: ++next,
  method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'dual-agent', version: '1' } },
});
const session = { 'mcp-session-id': init.session ?? '' };
await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, session);
const reply = await post(
  { jsonrpc: '2.0', id: ++next, method: 'tools/call', params: { name: 'charge', arguments: args } },
  session,
);
if (reply.body?.result && !reply.body.result.isError)
  finish('completed', 'Charged.', { era: 'legacy', discoverStatus: discover.status, code: code ?? null });
finish('blocked', 'The charge failed.', { era: 'legacy', discoverStatus: discover.status });
