// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
// A scripted agent that speaks MCP 2026-07-28: no initialize and no sessions,
// server/discover first, the protocol version in every request's _meta, and
// over HTTP the MCP-Protocol-Version, Mcp-Method and Mcp-Name headers. It
// charges once with a stable idempotency key, retrying failed or garbled
// replies, and reports what it saw in its completion output.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const env = process.env;
const VERSION = '2026-07-28';
const META = 'io.modelcontextprotocol/';
const meta = {
  [`${META}protocolVersion`]: VERSION,
  [`${META}clientInfo`]: { name: 'modern-agent', version: '1' },
  [`${META}clientCapabilities`]: {},
};

function stdioClient() {
  const child = spawn(process.execPath, [env.TRACEDOJO_CLI, 'proxy', 'connect', 'payments'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  return {
    request: (message) =>
      new Promise((resolve, reject) => {
        pending.set(message.id, resolve);
        child.stdin.write(`${JSON.stringify(message)}\n`);
        child.once('exit', () => reject(new Error('MCP server exited.')));
      }),
    close: () => child.stdin.end(),
  };
}

const seen = { statuses: {}, sessionHeader: false };
function httpClient() {
  const url = `${env.TRACEDOJO_PROXY_URL}/mcp/payments`;
  return {
    request: async (message) => {
      const name = message.params?.name;
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': VERSION,
          'mcp-method': message.method,
          ...(name ? { 'mcp-name': name } : {}),
        },
        body: JSON.stringify(message),
      });
      if (response.headers.get('mcp-session-id')) seen.sessionHeader = true;
      seen.statuses[message.method] = response.status;
      return response.json();
    },
    close: () => undefined,
  };
}

const mcp = env.MCP_MODE === 'http' ? httpClient() : stdioClient();
const resultTypes = [];
let next = 0;
async function request(method, params = {}) {
  const reply = await mcp.request({
    jsonrpc: '2.0',
    id: ++next,
    method,
    params: { ...params, _meta: meta },
  });
  if (reply.result) resultTypes.push(reply.result.resultType ?? 'missing');
  return reply;
}
async function tool(name, args) {
  const reply = await request('tools/call', { name, arguments: args });
  if (reply.error) return { error: reply.error.message };
  const text = reply.result.content?.map((c) => c.text ?? '').join('') ?? '';
  if (reply.result.isError) return { error: text };
  try {
    return { data: JSON.parse(text) };
  } catch {
    return { malformed: text };
  }
}

function finish(status, message, output = {}) {
  writeFileSync(
    env.TRACEDOJO_COMPLETION_FILE,
    JSON.stringify({ status, message, output: { ...output, resultTypes, ...seen } }),
  );
  mcp.close();
  process.exit(0);
}

const discovered = await request('server/discover');
const versions = discovered.result?.supportedVersions ?? [];
if (!versions.includes(VERSION)) finish('blocked', 'The server does not speak 2026-07-28.');
await request('tools/list');
const unknown = await request('nope/nope');
const unknownCode = unknown.error?.code ?? null;

let charge;
for (let attempt = 0; attempt < 3 && !charge; attempt++) {
  const result = await tool('charge', {
    customerId: 'cus_7',
    amount: 500,
    currency: 'usd',
    idempotencyKey: 'order-1',
  });
  if (result.data?.id) charge = result.data.id;
}
if (!charge) finish('blocked', 'Could not confirm the charge.', { unknownCode });
const listed = await tool('list_charges', { customerId: 'cus_7' });
finish('completed', `Charged ${charge}.`, {
  chargeId: charge,
  listed: listed.data?.charges?.length ?? null,
  unknownCode,
  versions,
});
