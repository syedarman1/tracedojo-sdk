// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { readFileSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import type { Json } from '../schema.js';
import { LineChannel, type Message } from '../proxy/mcp.js';
import { callTool, toolDefs, type McpOptions } from './tools.js';

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL = '2025-06-18';

const version = (() => {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    );
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

const params = (message: Message): Record<string, Json> => {
  const value = message.params;
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, Json>)
    : {};
};

/**
 * Serves TraceDojo's tools to a coding agent over MCP stdio. Resolves when
 * the client closes the input; in-flight test runs are cancelled.
 */
export function serveMcp(
  options: McpOptions,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): Promise<void> {
  return new Promise((done) => {
    const channel = new LineChannel(input, output);
    const running = new Map<Json, AbortController>();
    const reply = (id: Json, result: Json) =>
      channel.send({ jsonrpc: '2.0', id, result });
    const fail = (id: Json, code: number, message: string) =>
      channel.send({ jsonrpc: '2.0', id, error: { code, message } });

    channel.onClose = () => {
      for (const controller of running.values()) controller.abort();
      done();
    };
    channel.onMessage = (message) => {
      const id = message.id;
      const method = message.method;
      if (typeof method !== 'string') return; // A response; we send no requests.
      const isRequest = id !== undefined && id !== null;
      switch (method) {
        case 'initialize': {
          const asked = params(message).protocolVersion;
          reply(id!, {
            protocolVersion:
              typeof asked === 'string' && PROTOCOLS.includes(asked)
                ? asked
                : DEFAULT_PROTOCOL,
            capabilities: { tools: {} },
            serverInfo: { name: 'tracedojo', version },
            instructions:
              "Run this repository's TraceDojo suite to reproduce agent failures under controlled tool faults, explain them, and compare reports before and after a fix.",
          });
          return;
        }
        case 'ping':
          if (isRequest) reply(id!, {});
          return;
        case 'tools/list':
          reply(id!, { tools: toolDefs as unknown as Json });
          return;
        case 'notifications/cancelled':
          running.get(params(message).requestId ?? null)?.abort();
          return;
        case 'tools/call': {
          const { name, arguments: args } = params(message);
          if (typeof name !== 'string' || !toolDefs.some((t) => t.name === name)) {
            fail(id!, -32602, `Unknown tool: ${String(name)}.`);
            return;
          }
          const controller = new AbortController();
          running.set(id!, controller);
          void callTool(name, args ?? {}, options, controller.signal)
            .then((result) =>
              reply(id!, {
                content: [{ type: 'text', text: result.text }],
                isError: result.isError,
              }),
            )
            .finally(() => running.delete(id!));
          return;
        }
        default:
          if (isRequest) fail(id!, -32601, `Method not found: ${method}.`);
      }
    };
  });
}
