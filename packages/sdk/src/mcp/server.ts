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
 * the client closes the input or `stop` aborts, after in-flight test runs
 * have been cancelled and have exited.
 */
export function serveMcp(
  options: McpOptions,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
  stop?: AbortSignal,
): Promise<void> {
  return new Promise((done) => {
    const channel = new LineChannel(input, output);
    const running = new Map<Json, AbortController>();
    const pending = new Set<Promise<unknown>>();
    const reply = (id: Json, result: Json) =>
      channel.send({ jsonrpc: '2.0', id, result });
    const fail = (id: Json, code: number, message: string) =>
      channel.send({ jsonrpc: '2.0', id, error: { code, message } });

    channel.onClose = () => {
      for (const controller of running.values()) controller.abort();
      void Promise.allSettled(pending).then(() => done());
    };
    if (stop?.aborted) channel.close();
    else stop?.addEventListener('abort', () => channel.close(), { once: true });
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
              "Run this repository's TraceDojo suite to reproduce agent failures under controlled tool faults, explain them, compare reports before and after a fix, and find the commit where a scenario started failing.",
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
          const call = callTool(name, args ?? {}, options, controller.signal)
            .then((result) => {
              // A cancelled request gets no response (MCP cancellation).
              if (controller.signal.aborted) return;
              reply(id!, {
                content: [{ type: 'text', text: result.text }],
                isError: result.isError,
              });
            })
            .finally(() => {
              running.delete(id!);
              pending.delete(call);
            });
          pending.add(call);
          return;
        }
        default:
          if (isRequest) fail(id!, -32601, `Method not found: ${method}.`);
      }
    };
  });
}
