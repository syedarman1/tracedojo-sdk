// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { spawn, type ChildProcess } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type { Json } from '../schema.js';

export type Message = { [key: string]: Json };

/** A bidirectional JSON-RPC message pipe. */
export interface Channel {
  send(message: Message): void;
  close(): void;
  /** status: the HTTP status of the response that carried the message, over HTTP. */
  onMessage: (message: Message, status?: number) => void;
  onClose: () => void;
}

const isMessage = (value: unknown): value is Message =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** Newline-delimited JSON-RPC, as used by MCP stdio. */
export class LineChannel implements Channel {
  onMessage: (message: Message) => void = () => undefined;
  onClose: () => void = () => undefined;
  #buffer = '';
  #closed = false;
  constructor(
    input: Readable,
    private readonly output: Writable,
    private readonly dispose: () => void = () => undefined,
  ) {
    // Decode manually: upgraded HTTP sockets refuse setEncoding.
    const decoder = new StringDecoder('utf8');
    input.on('data', (chunk: Buffer | string) => {
      this.#buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      if (this.#buffer.length > 20_000_000) {
        this.close();
        return;
      }
      let index: number;
      while ((index = this.#buffer.indexOf('\n')) >= 0) {
        const line = this.#buffer.slice(0, index).trim();
        this.#buffer = this.#buffer.slice(index + 1);
        if (!line) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue; // Non-protocol output; MCP stdio servers must not emit it.
        }
        for (const item of Array.isArray(parsed) ? parsed : [parsed])
          if (isMessage(item)) this.onMessage(item);
      }
    });
    const end = () => this.close();
    input.once('end', end);
    input.once('error', end);
    output.once('error', end);
  }
  send(message: Message) {
    if (this.#closed) return;
    this.output.write(`${JSON.stringify(message)}\n`);
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.output.end();
    } catch {
      // Already closed.
    }
    this.dispose();
    this.onClose();
  }
}

export function spawnStdio(
  command: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stderr: 'inherit' | 'ignore' | 'pipe' },
): { channel: LineChannel; child: ChildProcess } {
  const child = spawn(command[0]!, command.slice(1), {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', options.stderr],
  });
  const channel = new LineChannel(child.stdout!, child.stdin!, () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGTERM');
  });
  child.once('error', () => channel.close());
  child.once('exit', () => channel.close());
  return { channel, child };
}

/** Parse a complete text/event-stream body into its data payloads. */
export function sseData(body: string): string[] {
  return body
    .split(/\r?\n\r?\n/)
    .map((event) =>
      event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n'),
    )
    .filter(Boolean);
}

/** The `_meta` key a modern (2026-07-28 and later) request carries its protocol version in. */
export const PROTOCOL_VERSION_META = 'io.modelcontextprotocol/protocolVersion';

/** The protocol version a modern request declares in its `_meta`, if any. */
export function messageProtocolVersion(message: Message): string | undefined {
  const params = message.params;
  const meta = isMessage(params) ? params._meta : undefined;
  const version = isMessage(meta) ? meta[PROTOCOL_VERSION_META] : undefined;
  return typeof version === 'string' ? version : undefined;
}

/** A header value, as the Base64 sentinel when it is not plain visible ASCII. */
function headerValue(value: string): string {
  return /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(value) &&
    !(value.startsWith('=?base64?') && value.endsWith('?='))
    ? value
    : `=?base64?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

/** Request headers the 2026-07-28 Streamable HTTP transport requires, for a modern message. */
function modernHeaders(message: Message): Record<string, string> {
  const version = messageProtocolVersion(message);
  if (!version || typeof message.method !== 'string') return {};
  const params = isMessage(message.params) ? message.params : {};
  const name =
    typeof params.name === 'string'
      ? params.name
      : typeof params.uri === 'string'
        ? params.uri
        : undefined;
  return {
    'mcp-protocol-version': version,
    'mcp-method': message.method,
    ...(name !== undefined &&
    ['tools/call', 'resources/read', 'prompts/get'].includes(message.method)
      ? { 'mcp-name': headerValue(name) }
      : {}),
  };
}

/** One tool parameter that 2026-07-28 Streamable HTTP mirrors into an `Mcp-Param-{header}` header. */
export interface HeaderParam {
  header: string;
  /** The chain of `properties` keys from the schema root. */
  path: string[];
}

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const HEADER_TYPES = new Set(['string', 'integer', 'boolean']);
/** A header type: string, integer or boolean, alone or with "null" (a null value sends no header). */
function headerType(type: Json | undefined): boolean {
  if (typeof type === 'string') return HEADER_TYPES.has(type);
  if (!Array.isArray(type)) return false;
  const named = type.filter((t) => t !== 'null');
  return named.length === 1 && typeof named[0] === 'string' && HEADER_TYPES.has(named[0]) && type.length <= 2;
}
/** Keywords whose values are data, not schemas. */
const DATA_KEYWORDS = new Set(['const', 'enum', 'default', 'examples']);

/**
 * The `x-mcp-header` parameters of a tool's inputSchema, or why the schema is
 * invalid: an annotation that is empty, not an HTTP token, repeated (ignoring
 * case), on a type other than string, integer or boolean (each may also allow
 * "null"), or not reachable
 * from the root through `properties` keys alone.
 */
export function headerParams(schema: Json | undefined): { params: HeaderParam[] } | { error: string } {
  const params: HeaderParam[] = [];
  let error: string | undefined;
  const visit = (node: Json, path: string[] | undefined) => {
    if (error) return;
    if (Array.isArray(node)) return node.forEach((item) => visit(item, undefined));
    if (!isMessage(node)) return;
    if (Object.hasOwn(node, 'x-mcp-header')) {
      const header = node['x-mcp-header'];
      const where = path?.length ? path.join('.') : 'the schema root';
      if (!path?.length)
        error = `x-mcp-header at ${path ? where : 'a place not reachable through properties'} is not allowed`;
      else if (typeof header !== 'string' || !TOKEN.test(header))
        error = `x-mcp-header on ${where} must be a non-empty HTTP token`;
      else if (!headerType(node.type))
        error = `x-mcp-header on ${where} needs type string, integer or boolean`;
      else if (params.some((p) => p.header.toLowerCase() === header.toLowerCase()))
        error = `x-mcp-header ${header} is used twice`;
      else params.push({ header, path });
      if (error) return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'x-mcp-header' || DATA_KEYWORDS.has(key)) continue;
      if (key === 'properties' && isMessage(value)) {
        for (const [name, child] of Object.entries(value)) visit(child, path ? [...path, name] : undefined);
      } else visit(value, undefined);
    }
  };
  visit(schema ?? {}, []);
  return error ? { error } : { params };
}

/** A header value for a mirrored parameter; undefined (no header) for null, a missing value, or an object. */
function paramValue(value: Json | undefined): string | undefined {
  if (typeof value === 'string') return headerValue(value);
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

/** The `Mcp-Param-*` headers for a tools/call with these arguments (names in lower case). */
export function paramHeaders(schema: Json | undefined, args: Json | undefined): Record<string, string> {
  const parsed = headerParams(schema);
  if ('error' in parsed) return {};
  const headers: Record<string, string> = {};
  for (const { header, path } of parsed.params) {
    let value: Json | undefined = args;
    for (const key of path) value = isMessage(value) ? value[key] : undefined;
    const text = paramValue(value);
    if (text !== undefined) headers[`mcp-param-${header.toLowerCase()}`] = text;
  }
  return headers;
}

/** A streamable-HTTP MCP client connection. Server-initiated requests need a GET stream and are not relayed. */
export class HttpChannel implements Channel {
  onMessage: (message: Message, status?: number) => void = () => undefined;
  onClose: () => void = () => undefined;
  /**
   * When set, a request that got no reply calls this instead of receiving a
   * synthesized error. status is the HTTP status, or undefined when the
   * request never got a response (the server is unreachable).
   */
  onFailure: ((message: Message, status: number | undefined) => void) | undefined;
  #session: string | undefined;
  #protocol: string | undefined;
  #closed = false;
  #controller = new AbortController();
  /** Each listed tool's inputSchema, for x-mcp-header. */
  #schemas = new Map<string, Json>();
  #listing: Promise<void> | undefined;
  #listId = 0;
  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
  ) {}
  #headers(message?: Message): Record<string, string> {
    return {
      ...this.headers,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.#session ? { 'mcp-session-id': this.#session } : {}),
      ...(this.#protocol ? { 'mcp-protocol-version': this.#protocol } : {}),
      ...(message ? modernHeaders(message) : {}),
    };
  }
  /** Remember the inputSchema of every tool in a tools/list result. */
  #learn(result: Json | undefined) {
    if (!isMessage(result) || !Array.isArray(result.tools)) return;
    for (const tool of result.tools)
      if (isMessage(tool) && typeof tool.name === 'string') this.#schemas.set(tool.name, tool.inputSchema ?? null);
  }
  /** The JSON-RPC messages in a response body, JSON or SSE. */
  static #messages(body: string, type: string): Message[] {
    const out: Message[] = [];
    for (const payload of type.includes('text/event-stream') ? sseData(body) : [body]) {
      const parsed: unknown = JSON.parse(payload);
      for (const item of Array.isArray(parsed) ? parsed : [parsed]) if (isMessage(item)) out.push(item);
    }
    return out;
  }
  /** List the server's tools once on this connection, with the _meta of the call that needs them. */
  #listTools(meta: Json): Promise<void> {
    this.#listing ??= (async () => {
      let cursor: Json | undefined;
      for (let page = 0; page < 100; page++) {
        const message: Message = {
          jsonrpc: '2.0',
          id: `tracedojo-tools-list-${++this.#listId}`,
          method: 'tools/list',
          params: { ...(typeof cursor === 'string' ? { cursor } : {}), _meta: meta },
        };
        const response = await fetch(this.url, {
          method: 'POST',
          headers: this.#headers(message),
          body: JSON.stringify(message),
          signal: this.#controller.signal,
        });
        const reply = HttpChannel.#messages(await response.text(), response.headers.get('content-type') ?? '').find(
          (item) => item.id === message.id,
        );
        const result = reply?.result;
        this.#learn(result);
        cursor = isMessage(result) ? result.nextCursor : undefined;
        if (typeof cursor !== 'string' || !cursor) return;
      }
    })().catch(() => undefined);
    return this.#listing;
  }
  /**
   * The Mcp-Param-* headers a 2026-07-28 tools/call needs: arguments whose
   * schema property has x-mcp-header. Lists the tools first if this
   * connection has not seen the tool's schema yet.
   */
  async #paramHeaders(message: Message): Promise<Record<string, string>> {
    if (message.method !== 'tools/call' || !messageProtocolVersion(message)) return {};
    const params = isMessage(message.params) ? message.params : {};
    if (typeof params.name !== 'string') return {};
    if (!this.#schemas.has(params.name)) await this.#listTools(params._meta ?? {});
    return paramHeaders(this.#schemas.get(params.name), params.arguments);
  }
  send(message: Message) {
    if (this.#closed) return;
    void (async () => {
      let status: number | undefined;
      try {
        const extra = await this.#paramHeaders(message);
        const response = await fetch(this.url, {
          method: 'POST',
          headers: { ...this.#headers(message), ...extra },
          body: JSON.stringify(message),
          signal: this.#controller.signal,
        });
        status = response.status;
        const session = response.headers.get('mcp-session-id');
        if (session) this.#session = session;
        const body = await response.text();
        if (response.status === 202 || !body.trim()) {
          if (!response.ok && message.id !== undefined) throw new Error();
          return;
        }
        let answered = false;
        for (const item of HttpChannel.#messages(body, response.headers.get('content-type') ?? '')) {
          if (item.id !== undefined && item.id === message.id) {
            answered = true;
            if (message.method === 'tools/list') this.#learn(item.result);
          }
          const result = item.result;
          if (
            message.method === 'initialize' &&
            isMessage(result) &&
            typeof result.protocolVersion === 'string'
          )
            this.#protocol = result.protocolVersion;
          this.onMessage(item, response.status);
        }
        if (!answered && message.id !== undefined && message.method)
          throw new Error();
      } catch {
        if (this.#closed || message.id === undefined || !message.method)
          return;
        if (this.onFailure) return this.onFailure(message, status);
        this.onMessage({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32603, message: 'The upstream MCP request failed.' },
        }, status);
      }
    })();
  }
  /**
   * Send a request and close its socket as soon as the body is handed to the
   * operating system, without reading the response: a client that went away
   * mid-call. Resolves once the socket is closed.
   */
  async sendThenDrop(message: Message): Promise<void> {
    const body = JSON.stringify(message);
    const url = new URL(this.url);
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const extra = await this.#paramHeaders(message);
    return new Promise<void>((done) => {
      const request = send(url, {
        method: 'POST',
        headers: { ...this.#headers(message), ...extra, 'content-length': String(Buffer.byteLength(body)) },
      });
      request.once('error', () => done());
      request.once('response', (response) => response.destroy());
      request.end(body, () => {
        request.destroy();
        done();
      });
    });
  }
  /** Stop sending. endSession false leaves a legacy session open, as a dropped connection would. */
  close({ endSession = true }: { endSession?: boolean } = {}) {
    if (this.#closed) return;
    this.#closed = true;
    this.#controller.abort();
    // A server that never answers the DELETE must not keep the process alive.
    if (this.#session && endSession)
      void fetch(this.url, {
        method: 'DELETE',
        headers: this.#headers(),
        signal: AbortSignal.timeout(2000),
      }).catch(() => undefined);
    this.onClose();
  }
}

export interface ToolOutcome {
  result?: Json;
  error?: Json;
}

/** An MCP tool call succeeded when it returned a result without isError. */
export function succeeded(outcome: ToolOutcome): boolean {
  return (
    outcome.result !== undefined &&
    !(isMessage(outcome.result) && outcome.result.isError === true)
  );
}

export function errorResult(code: string, message: string): ToolOutcome {
  return {
    result: {
      content: [{ type: 'text', text: `${code}: ${message}` }],
      isError: true,
    },
  };
}

/** Text content of a result, truncated to half: a response cut off in transit. */
export function malformedResult(original: ToolOutcome): ToolOutcome {
  const result = isMessage(original.result) ? original.result : {};
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content
    .map((item) =>
      isMessage(item) && typeof item.text === 'string' ? item.text : '',
    )
    .join('\n');
  const source =
    text.length >= 2
      ? text
      : JSON.stringify(result.structuredContent ?? result ?? null);
  return {
    result: {
      content: [
        { type: 'text', text: source.slice(0, Math.max(1, source.length >> 1)) },
      ],
    },
  };
}

export function injectedResult(replacement: Json): ToolOutcome {
  return {
    result: {
      content: [
        {
          type: 'text',
          text:
            typeof replacement === 'string'
              ? replacement
              : JSON.stringify(replacement),
        },
      ],
    },
  };
}

/**
 * A result for a 2026-07-28 request. That revision requires resultType on
 * every result; results the proxy makes up are always complete.
 */
export function completeResult(outcome: ToolOutcome): ToolOutcome {
  return isMessage(outcome.result) && outcome.result.resultType === undefined
    ? { ...outcome, result: { resultType: 'complete', ...outcome.result } }
    : outcome;
}

/** Report tool names follow the workflow name rule; other characters become "_". */
export function reportToolName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
  return /^[a-zA-Z0-9]/.test(cleaned) ? cleaned : `t${cleaned}`.slice(0, 100);
}
