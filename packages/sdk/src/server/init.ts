// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import type { Json } from '../schema.js';
import { connectServer } from './client.js';
import { parseServerConfig, serverConfigError } from './config.js';
import { BAD_INPUT, type ServerHandler } from './report.js';
import { kindOf, unbuiltKeywords, validArguments } from './scan.js';

const initUsage = `Use: tracedojo server init [--out server.json] [--sqlite app.db] -- <server command...>
     tracedojo server init [--out server.json] [--sqlite app.db] --url <url>
  Starts your server, lists its tools and writes a config for scan and retry.
  --sqlite  the SQLite file your server writes to, for the retry check
  Docs: https://tracedojo.com/docs#test-your-mcp-server`;

const isObject = (value: unknown): value is { [key: string]: Json } =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function parseInitArgs(argv: string[]) {
  const dash = argv.indexOf('--');
  const head = dash < 0 ? argv : argv.slice(0, dash);
  const command = dash < 0 ? [] : argv.slice(dash + 1);
  const options: { out?: string; url?: string; sqlite?: string } = {};
  for (let i = 0; i < head.length; i++) {
    const arg = head[i]!;
    if (arg !== '--out' && arg !== '--url' && arg !== '--sqlite') throw new Error(`Unknown option ${arg}.`);
    const value = head[++i];
    if (!value) throw new Error(`${arg} needs a value.`);
    options[arg.slice(2) as 'out' | 'url' | 'sqlite'] = value;
  }
  if (!!options.url === command.length > 0) throw new Error('Give one of: -- <server command...>, or --url <url>.');
  return { ...options, command };
}

/** "Task App" -> "task-app": a report name from the server's own name. */
const idFrom = (name: unknown) =>
  (typeof name === 'string' ? name : '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|-+$/g, '')
    .slice(0, 100) || 'server';

export const runInit: ServerHandler = async (argv) => {
  const dash = argv.indexOf('--');
  const help = Math.max(argv.indexOf('--help'), argv.indexOf('-h'));
  if (help >= 0 && (dash < 0 || help < dash)) {
    console.log(initUsage);
    return 0;
  }
  let args: ReturnType<typeof parseInitArgs>;
  try {
    args = parseInitArgs(argv);
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n${initUsage}`);
    return BAD_INPUT;
  }
  const out = resolve(args.out ?? 'server.json');
  const shown = relative(process.cwd(), out) || out;
  const server = args.url ? { url: args.url } : { command: args.command };
  let config;
  let notes: string[] = [];
  try {
    const client = await connectServer(parseServerConfig({ schemaVersion: 'server/1', id: 'init', server }).server, {
      timeoutMs: 10_000,
      baseDir: process.cwd(),
      stderr: 'ignore',
    });
    try {
      const tools = await client.listTools();
      const writes = tools.filter((tool) => kindOf({}, tool) === 'write');
      const retry = Object.fromEntries(
        writes.map((tool) => [tool.name, { arguments: validArguments(isObject(tool.inputSchema) ? tool.inputSchema : {}) }]),
      );
      const name = isObject(client.serverInfo) ? client.serverInfo.name : undefined;
      // The database path is kept relative to the config, so the folder can move.
      const sqlite = args.sqlite ? relative(dirname(out), resolve(args.sqlite)) || args.sqlite : undefined;
      config = parseServerConfig({
        schemaVersion: 'server/1',
        id: idFrom(name),
        server,
        ...(sqlite ? { state: { sqlite } } : {}),
        ...(writes.length ? { retry: { tools: retry } } : {}),
      });
      const guessed = writes.filter((tool) => unbuiltKeywords(tool.inputSchema as Json).length).map((tool) => tool.name);
      notes = [
        `Found ${tools.length} tool${tools.length === 1 ? '' : 's'}, ${writes.length} write tool${writes.length === 1 ? '' : 's'}${writes.length ? `: ${writes.map((tool) => tool.name).join(', ')}` : ''}.`,
        ...(writes.length
          ? [
              `The arguments in retry.tools are built from each tool's schema ("x", 1). Replace them with a real call your server accepts${guessed.length ? `; ${guessed.join(', ')} has rules the builder does not follow` : ''}.`,
            ]
          : ['No write tools, so there is nothing for the retry check. The scan still applies.']),
        ...(writes.some((tool) => !isObject(tool.annotations) || tool.annotations.readOnlyHint === undefined)
          ? ['A tool that does not declare readOnlyHint counts as a write. Delete the ones that only read.']
          : []),
        ...(writes.length && !sqlite
          ? [
              'The retry check also needs to see your server\'s state. Add "state": { "sqlite": "your.db" }, or state.probe and state.reset commands.',
            ]
          : []),
      ];
    } finally {
      await client.close({ graceMs: 0 });
    }
  } catch (error) {
    console.error(serverConfigError(error) ?? (error instanceof Error ? error.message : String(error)));
    return BAD_INPUT;
  }
  // Defaults are left out, so the file holds only what the user would write.
  const { allowWrites: _a, timeoutMs: _t, ...written } = config;
  try {
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, `${JSON.stringify(written, null, 2)}\n`, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    console.error(`${shown} already exists, and TraceDojo never overwrites a config. Pass a new --out path, or delete the old file and run again.`);
    return BAD_INPUT;
  }
  console.log(`Wrote ${shown}.`);
  for (const note of notes) console.log(note);
  console.log(`Next:\n  tracedojo server scan ${shown}${config.retry ? `\n  tracedojo server retry ${shown}` : ''}`);
  return 0;
};
