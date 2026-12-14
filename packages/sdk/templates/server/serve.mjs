// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
// Transport plumbing for the fixture servers: stdio, or HTTP with --http PORT.
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';

/**
 * handle(message, http) returns { status?, body? } or a promise of it.
 * body undefined means no reply (a notification).
 */
export function serve(handle) {
  const index = process.argv.indexOf('--http');
  if (index < 0) {
    const send = (body) => process.stdout.write(`${JSON.stringify(body)}\n`);
    createInterface({ input: process.stdin }).on('line', async (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      const { body } = await handle(message, undefined);
      if (body !== undefined) send(body);
    });
    return;
  }
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', async () => {
      const reply = (status, body, headers = {}) => {
        response.writeHead(status, { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers });
        response.end(body === undefined ? undefined : JSON.stringify(body));
      };
      let message;
      try {
        message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return reply(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      const { status, body, headers } = await handle(message, request);
      reply(status ?? (body === undefined ? 202 : 200), body, headers);
    });
  });
  server.listen(Number(process.argv[index + 1] ?? 0), '127.0.0.1', () => {
    process.stdout.write(`listening http://127.0.0.1:${server.address().port}/mcp\n`);
  });
}
