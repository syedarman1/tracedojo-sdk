// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import type { ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import type { Json } from '../schema.js';
import type { ProxyServer } from '../proxy/config.js';
import {
  headerParams,
  HttpChannel,
  PROTOCOL_VERSION_META,
  spawnStdio,
  type Channel,
  type Message,
} from '../proxy/mcp.js';
import { sdkVersion } from '../version.js';

/**
 * modern: 2026-07-28 and later. No handshake; every request carries its
 * protocol version in `_meta`. legacy: the `initialize` handshake.
 */
export type Era = 'modern' | 'legacy';
export const MODERN_VERSION = '2026-07-28';
export const LEGACY_VERSION = '2025-11-25';
/** HeaderMismatch, MissingRequiredClientCapability, UnsupportedProtocolVersion. */
export const MODERN_ERRORS = new Set([-32020, -32021, -32022]);
const META = 'io.modelcontextprotocol/';

/** What happened to one request. `sent` is the exact message that went out. */
export type Outcome =
  /** The server answered: `message` has a `result` or an `error`. status: the HTTP status, over HTTP. */
  | { kind: 'reply'; sent: Message; message: Message; ms: number; status?: number }
  /** The server answered, and the reply was thrown away on purpose. */
  | { kind: 'lost'; sent: Message; message: Message }
  /** No answer within the timeout. */
  | { kind: 'hang'; sent: Message; timeoutMs: number }
  /** The server process exited, or the connection broke or was refused. */
  | { kind: 'crash'; sent: Message; detail: string; stderr?: string }
  /** This client closed the connection before the answer came. */
  | { kind: 'closed'; sent: Message }
  /** An HTTP response came back without a JSON-RPC answer to this request. */
  | { kind: 'bad_reply'; sent: Message; status: number };

export interface RequestOptions {
  /** Overrides the client's timeout for this request. */
  timeoutMs?: number;
  /** Wait for the reply, then report it as lost. */
  dropReply?: boolean;
}

export interface ConnectOptions {
  /** Per-request timeout before an outcome counts as a hang. Default 10000. */
  timeoutMs?: number;
  /** How long the stdio `server/discover` probe waits before assuming legacy. Default min(timeoutMs, 3000). */
  discoverTimeoutMs?: number;
  /** Folder that a relative server `cwd` is read against. Default: the current folder. */
  baseDir?: string;
  /** Server stderr. Default ignore. */
  stderr?: 'inherit' | 'ignore';
  /** Skip era detection. */
  era?: Era;
}

export type Tool = { name: string; [key: string]: Json };

type Pending = {
  sent: Message;
  started: number;
  drop: boolean;
  settle: (outcome: Outcome) => void;
  timer: NodeJS.Timeout;
};

const isObject = (value: unknown): value is { [key: string]: Json } =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** Connect, detect the era (server/discover first, then initialize), and return a ready client. */
export async function connectServer(
  spec: ProxyServer,
  options: ConnectOptions = {},
): Promise<McpClient> {
  const client = new McpClient(spec, options);
  await client.open();
  return client;
}

/**
 * Learn a server's era with the same probe connectServer uses, then
 * disconnect. undefined when the server could not be reached or rejected
 * both handshakes.
 */
export async function detectEra(
  spec: ProxyServer,
  options: ConnectOptions = {},
): Promise<Era | undefined> {
  const client = new McpClient(spec, options);
  try {
    await client.open();
  } catch {
    // open() already closed what it started; era is set if the probe got that far.
    return client.era;
  }
  await client.close({ graceMs: 0 }).catch(() => undefined);
  return client.era;
}

/** A dual-era MCP client for testing a server: it reports hangs, crashes and dropped replies as outcomes. */
export class McpClient {
  era: Era | undefined;
  protocolVersion = '';
  serverInfo: Json | undefined;
  capabilities: Json | undefined;
  readonly timeoutMs: number;
  /**
   * Tools the last listTools() left out over 2026-07-28 HTTP because an
   * x-mcp-header annotation was invalid, as the spec requires.
   */
  rejectedTools: { tool: string; reason: string }[] = [];
  #channel: Channel | undefined;
  #child: ChildProcess | undefined;
  #pending = new Map<number, Pending>();
  #nextId = 1;
  #closing = false;
  #dead: string | undefined;
  /** The end of the server's stderr, for start-up errors. */
  #stderr = '';
  #spawnError: NodeJS.ErrnoException | undefined;

  constructor(
    readonly spec: ProxyServer,
    readonly options: ConnectOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.era = options.era;
  }

  /** True once a stdio server process has exited. */
  get exited(): boolean {
    return !!this.#child && this.#exitedProcess(this.#child);
  }

  #exitedProcess(child: ChildProcess): boolean {
    return child.exitCode !== null || child.signalCode !== null;
  }

  /** Start the transport and run the handshake for the server's era. */
  async open(): Promise<void> {
    this.#closing = false;
    this.#dead = undefined;
    const spec = this.spec;
    if ('command' in spec) {
      const { channel, child } = spawnStdio(spec.command, {
        cwd: resolve(this.options.baseDir ?? process.cwd(), spec.cwd ?? '.'),
        env: { ...process.env, ...spec.env },
        stderr: 'pipe',
      });
      this.#stderr = '';
      this.#spawnError = undefined;
      // Before spawnStdio's own listener, which closes the channel.
      child.prependOnceListener('error', (error) => (this.#spawnError = error));
      // Keep the tail for start-up errors, and pass it on when asked to.
      child.stderr?.on('data', (chunk: Buffer) => {
        this.#stderr = (this.#stderr + chunk.toString('utf8')).slice(-4000);
        if (this.options.stderr === 'inherit') process.stderr.write(chunk);
      });
      this.#channel = channel;
      this.#child = child;
    } else {
      const channel = new HttpChannel(spec.url, spec.headers ?? {});
      channel.onFailure = (message, status) => {
        const pending = this.#take(message.id);
        if (!pending) return;
        pending.settle(
          status === undefined
            ? { kind: 'crash', sent: pending.sent, detail: 'The HTTP connection failed or was refused.' }
            : { kind: 'bad_reply', sent: pending.sent, status },
        );
      };
      this.#channel = channel;
      this.#child = undefined;
    }
    const channel = this.#channel;
    channel.onMessage = (message, status) => {
      const pending = this.#take(message.id);
      if (!pending) return;
      pending.settle(
        pending.drop
          ? { kind: 'lost', sent: pending.sent, message }
          : {
              kind: 'reply',
              sent: pending.sent,
              message,
              ms: Date.now() - pending.started,
              ...(status === undefined ? {} : { status }),
            },
      );
    };
    channel.onClose = () => {
      if (channel !== this.#channel) return;
      const child = this.#child;
      const closing = this.#closing;
      // The stdout pipe can end before the exit event; mark the client dead now, settle once the exit code is known.
      this.#dead = closing ? 'closed' : 'The server closed the connection.';
      const settle = () => {
        if (!closing && child && this.#spawnError) this.#dead = this.#startError(this.#spawnError);
        else if (!closing && child && this.#exitedProcess(child))
          this.#dead =
            child.exitCode !== null
              ? `The server process exited with code ${child.exitCode}${exitMeaning(child.exitCode)}.`
              : `The server process was killed by ${child.signalCode}.`;
        for (const id of [...this.#pending.keys()]) {
          const pending = this.#take(id)!;
          pending.settle(
            closing
              ? { kind: 'closed', sent: pending.sent }
              : { kind: 'crash', sent: pending.sent, detail: this.#dead!, stderr: errorLine(this.#shownStderr())?.slice(0, 500) },
          );
        }
      };
      if (closing || !child || this.#exitedProcess(child) || this.#spawnError) return settle();
      const timer = setTimeout(settle, 1000);
      child.once('exit', () => {
        clearTimeout(timer);
        settle();
      });
    };
    try {
      await this.#handshake();
    } catch (error) {
      // Stop what open() started, so a server that never answers cannot keep the process alive.
      const child = this.#child;
      await this.close({ graceMs: 0 }).catch(() => undefined);
      // Let the last stderr output arrive, then add it to the error.
      if (child && child.pid && child.stdio[2] && !child.stdio[2].closed)
        await new Promise<void>((done) => {
          const timer = setTimeout(done, 500);
          child.once('close', () => {
            clearTimeout(timer);
            done();
          });
        });
      const lines = stderrLines(this.#shownStderr());
      const cause = errorLine(this.#shownStderr());
      const last = lines.slice(-5);
      // A stack trace ends with frames; keep the line that says what went wrong.
      const tail = [...(cause && !last.includes(cause) ? [cause, '...'] : []), ...last].map(
        (line) => `  ${line.slice(0, 500)}`,
      );
      if (tail.length && error instanceof Error)
        error.message += `\nLast lines the server wrote to stderr:\n${tail.join('\n')}`;
      throw error;
    }
  }

  /**
   * The server's stderr with the config's env values replaced by their names,
   * so a secret the server prints as it dies does not reach a terminal or report.
   */
  #shownStderr(): string {
    const env = 'command' in this.spec ? (this.spec.env ?? {}) : {};
    let text = this.#stderr;
    for (const [name, value] of Object.entries(env).sort((a, b) => b[1].length - a[1].length))
      if (value.length >= 4) text = text.split(value).join(`[${name}]`);
    return text;
  }

  /** Why a server command could not start, naming only the program, never its arguments. */
  #startError(error: NodeJS.ErrnoException): string {
    const program = 'command' in this.spec ? this.spec.command[0] : 'the server';
    if (error.code === 'ENOENT') return `${program}: command not found. Check the server command and PATH.`;
    if (error.code === 'EACCES') return `${program}: permission denied. Check that it is executable.`;
    return `${program} could not start (${error.code ?? 'unknown error'}).`;
  }

  async #handshake() {
    if (this.era === 'legacy') return this.#initialize();
    if (this.era === 'modern') return;
    const probe = await this.request(
      'server/discover',
      {},
      {
        timeoutMs:
          this.options.discoverTimeoutMs ?? Math.min(this.timeoutMs, 3000),
      },
      MODERN_VERSION,
    );
    if (probe.kind === 'crash' || probe.kind === 'closed')
      throw new Error(`Could not reach the MCP server: ${describe(probe)}`);
    if (probe.kind === 'reply' && isObject(probe.message.result)) {
      const result = probe.message.result;
      const versions = Array.isArray(result.supportedVersions)
        ? result.supportedVersions
        : [];
      if (!versions.includes(MODERN_VERSION))
        throw new Error(
          `The server supports ${versions.join(', ') || 'no listed versions'}, not ${MODERN_VERSION}.`,
        );
      this.era = 'modern';
      this.protocolVersion = MODERN_VERSION;
      this.capabilities = result.capabilities;
      this.serverInfo = isObject(result._meta)
        ? result._meta[`${META}serverInfo`]
        : undefined;
      return;
    }
    const error =
      probe.kind === 'reply' && isObject(probe.message.error)
        ? probe.message.error
        : undefined;
    if (error && MODERN_ERRORS.has(error.code as number)) {
      // A modern server that rejected our version. Fall back only if it also speaks legacy.
      const supported =
        isObject(error.data) && Array.isArray(error.data.supported)
          ? error.data.supported.filter((v): v is string => typeof v === 'string')
          : [];
      if (!supported.some((v) => v < MODERN_VERSION))
        throw new Error(
          `The server answered server/discover with error ${error.code}: ${String(error.message)}`,
        );
    }
    // Any other error, silence, or a 4xx without a modern error body: a legacy server.
    this.era = 'legacy';
    await this.#initialize();
  }

  async #initialize() {
    const outcome = await this.request('initialize', {
      protocolVersion: LEGACY_VERSION,
      capabilities: {},
      clientInfo: { name: 'tracedojo', version: sdkVersion },
    });
    const result =
      outcome.kind === 'reply' && isObject(outcome.message.result)
        ? outcome.message.result
        : undefined;
    if (!result)
      throw new Error(`The MCP server did not complete initialize: ${describe(outcome)}`);
    this.era = 'legacy';
    this.protocolVersion =
      typeof result.protocolVersion === 'string'
        ? result.protocolVersion
        : LEGACY_VERSION;
    this.capabilities = result.capabilities;
    this.serverInfo = result.serverInfo;
    this.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  /** Send a raw JSON-RPC message as is. Replies to it are not tracked. */
  send(message: Message): void {
    this.#channel?.send(message);
  }

  /**
   * Send a request with a fresh ID. Modern-era requests get the protocol
   * version, client info and capabilities in `params._meta`.
   */
  request(
    method: string,
    params: { [key: string]: Json } = {},
    options: RequestOptions = {},
    version: string | undefined = this.era === 'modern' ? this.protocolVersion : undefined,
  ): Promise<Outcome> {
    return this.#exchange(this.#build(method, params, version), options);
  }

  #build(method: string, params: { [key: string]: Json }, version: string | undefined): Message {
    const meta = isObject(params._meta) ? params._meta : {};
    return {
      jsonrpc: '2.0',
      id: this.#nextId++,
      method,
      params: version
        ? {
            ...params,
            _meta: {
              [PROTOCOL_VERSION_META]: version,
              [`${META}clientInfo`]: { name: 'tracedojo', version: sdkVersion },
              [`${META}clientCapabilities`]: {},
              ...meta,
            },
          }
        : params,
    };
  }

  /**
   * Call a tool, then cut the connection as soon as the request is written,
   * without waiting for the reply. Settles as "closed"; a later reply is never
   * read. The client is closed afterwards: call open() to go on.
   *
   * stdio: the request line is flushed into the server's stdin and stdin is
   * then closed, so the server reads the whole request and then end of input,
   * as when a client goes away. The server gets up to waitMs to exit before it
   * is stopped. HTTP: the socket is closed once the request body is handed to
   * the operating system, without ending the session.
   */
  async callToolThenDrop(
    name: string,
    args: Json,
    { waitMs = this.timeoutMs }: { waitMs?: number } = {},
  ): Promise<Outcome> {
    const sent = this.#build(
      'tools/call',
      { name, arguments: args },
      this.era === 'modern' ? this.protocolVersion : undefined,
    );
    const channel = this.#channel;
    if (this.#dead || !channel)
      return this.#dead === 'closed' || !channel
        ? { kind: 'closed', sent }
        : { kind: 'crash', sent, detail: this.#dead! };
    // Whatever the server answers from here on is never read.
    channel.onMessage = () => undefined;
    this.#closing = true;
    this.#dead = 'closed';
    const child = this.#child;
    if (child?.stdin) {
      const stdin = child.stdin;
      await new Promise<void>((done) => {
        stdin.once('error', () => done());
        stdin.write(`${JSON.stringify(sent)}\n`, () => done());
      });
      stdin.end();
      if (!this.#exitedProcess(child))
        await new Promise<void>((done) => {
          const timer = setTimeout(done, waitMs);
          child.once('exit', () => {
            clearTimeout(timer);
            done();
          });
        });
    } else if (channel instanceof HttpChannel) {
      await channel.sendThenDrop(sent);
    }
    await this.close({ graceMs: 0, endSession: false });
    return { kind: 'closed', sent };
  }

  callTool(
    name: string,
    args: Json,
    options: RequestOptions = {},
  ): Promise<Outcome> {
    return this.request('tools/call', { name, arguments: args }, options);
  }

  /** Every tool, following pagination. Throws if the server does not list them. */
  async listTools(): Promise<Tool[]> {
    const tools: Tool[] = [];
    this.rejectedTools = [];
    const checkHeaders = this.era === 'modern' && !('command' in this.spec);
    let cursor: Json | undefined;
    for (let page = 0; page < 100; page++) {
      const outcome = await this.request(
        'tools/list',
        cursor === undefined ? {} : { cursor },
      );
      const result =
        outcome.kind === 'reply' && isObject(outcome.message.result)
          ? outcome.message.result
          : undefined;
      if (!result || !Array.isArray(result.tools))
        throw new Error(`tools/list failed: ${describe(outcome)}`);
      for (const tool of result.tools) {
        if (!isObject(tool) || typeof tool.name !== 'string') continue;
        const parsed = checkHeaders ? headerParams(tool.inputSchema) : undefined;
        if (parsed && 'error' in parsed) this.rejectedTools.push({ tool: tool.name, reason: parsed.error });
        else tools.push(tool as Tool);
      }
      cursor = result.nextCursor;
      if (typeof cursor !== 'string' || !cursor) return tools;
    }
    return tools;
  }

  /**
   * Close the connection. In-flight requests get up to graceMs to finish;
   * the rest settle as "closed". A stdio server is then stopped.
   */
  async close({
    graceMs = 1000,
    endSession = true,
  }: { graceMs?: number; endSession?: boolean } = {}): Promise<void> {
    if (this.#pending.size && !this.#dead)
      await new Promise<void>((done) => {
        const started = Date.now();
        const check = setInterval(() => {
          if (!this.#pending.size || Date.now() - started >= graceMs) {
            clearInterval(check);
            done();
          }
        }, 5);
      });
    this.#closing = true;
    const child = this.#child;
    const channel = this.#channel;
    if (channel instanceof HttpChannel) channel.close({ endSession });
    else channel?.close();
    if (child && child.exitCode === null && child.signalCode === null)
      await new Promise<void>((done) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          done();
        }, 2000);
        child.once('exit', () => {
          clearTimeout(timer);
          done();
        });
      });
  }

  /** Close, start a new connection, and redo the handshake for the known era. */
  async reconnect(options?: { graceMs?: number }): Promise<void> {
    await this.close(options);
    await this.open();
  }

  #exchange(sent: Message, options: RequestOptions): Promise<Outcome> {
    if (this.#dead)
      return Promise.resolve(
        this.#dead === 'closed'
          ? { kind: 'closed', sent }
          : { kind: 'crash', sent, detail: this.#dead },
      );
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    return new Promise<Outcome>((settle) => {
      const id = sent.id as number;
      this.#pending.set(id, {
        sent,
        started: Date.now(),
        drop: options.dropReply ?? false,
        settle,
        timer: setTimeout(() => {
          if (this.#take(id)) settle({ kind: 'hang', sent, timeoutMs });
        }, timeoutMs),
      });
      this.#channel!.send(sent);
    });
  }

  #take(id: Json | undefined): Pending | undefined {
    if (typeof id !== 'number') return undefined;
    const pending = this.#pending.get(id);
    if (!pending) return undefined;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    return pending;
  }
}

/** What a common exit code usually means, as " (...)", or nothing. */
function exitMeaning(code: number): string {
  if (code === 127) return ' (command not found)';
  if (code === 126) return ' (not executable)';
  if (code > 128 && code < 160) return ` (killed by signal ${code - 128})`;
  return '';
}

/** One line on what happened to a request, for errors and reports. */
export function describe(outcome: Outcome): string {
  switch (outcome.kind) {
    case 'reply':
    case 'lost': {
      const error = outcome.message.error;
      return isObject(error)
        ? `error ${String(error.code)}: ${String(error.message)}`
        : `${outcome.kind === 'lost' ? 'dropped ' : ''}result ${JSON.stringify(outcome.message.result)}`;
    }
    case 'hang':
      return `no reply within ${outcome.timeoutMs} ms`;
    case 'crash':
      return outcome.detail;
    case 'closed':
      return 'the connection was closed before a reply';
    case 'bad_reply':
      return `HTTP ${outcome.status} without a JSON-RPC reply`;
  }
}

const stderrLines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean);

/** The line of a server's stderr that names the error: the last "SomeError: message", else the last line. */
function errorLine(text: string): string | undefined {
  const lines = stderrLines(text);
  const named = [...lines].reverse().find((line) => /(Error|Exception)\b[^:]*:\s*\S/.test(line));
  return (named ?? lines.at(-1))?.trim();
}
