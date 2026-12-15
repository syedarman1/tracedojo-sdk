// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { boundedJson, type Json } from '../schema.js';
import { runStateCommand } from '../state-command.js';
import { expandRecord } from '../proxy/config.js';
import { connectServer, describe, MODERN_ERRORS, type McpClient, type Outcome, type Tool } from './client.js';
import { parseServerConfig, serverConfigError, type ServerConfig } from './config.js';
import {
  BAD_INPUT,
  formatServerReport,
  reserveOut,
  serverExitCode,
  type ServerCase,
  type ServerHandler,
  type ServerReport,
} from './report.js';

export const scanUsage = `Use: tracedojo server scan <config.json> [--out report.json]
  tracedojo server scan [--out report.json] -- <server command...>
  tracedojo server scan [--out report.json] --url <url>`;

type JsonObject = { [key: string]: Json };
type Schema = JsonObject;

/** One invalid input for one tool. */
export interface ScanInput {
  case: string;
  arguments: JsonObject;
}

/** A scan report: the server-report/1 shape plus the tools it chose not to call. */
export interface ScanReport extends ServerReport {
  skipped: { tool: string; reason: string }[];
}

const isObject = (value: unknown): value is JsonObject =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const types = (schema: Schema): string[] =>
  typeof schema.type === 'string'
    ? [schema.type]
    : Array.isArray(schema.type)
      ? schema.type.filter((t): t is string => typeof t === 'string')
      : [];

function matchesType(type: string, value: Json): boolean {
  switch (type) {
    case 'integer':
      return Number.isInteger(value);
    case 'number':
      return typeof value === 'number';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isObject(value);
    case 'null':
      return value === null;
    default:
      return typeof value === type;
  }
}

/** A value the schema accepts, so each case breaks one rule at a time. */
function validValue(schema: Schema): Json {
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0]!;
  if (schema.default !== undefined) return schema.default;
  const type = types(schema)[0];
  const num = (key: string) => (typeof schema[key] === 'number' ? (schema[key] as number) : undefined);
  switch (type) {
    case 'integer':
    case 'number': {
      const low = num('minimum') ?? (num('exclusiveMinimum') ?? 0) + 1;
      const high = num('maximum') ?? (num('exclusiveMaximum') === undefined ? undefined : num('exclusiveMaximum')! - 1);
      const value = Math.max(low, 1);
      return type === 'integer' ? Math.ceil(high === undefined ? value : Math.min(value, high)) : high === undefined ? value : Math.min(value, high);
    }
    case 'string':
      return 'x'.repeat(Math.max(num('minLength') ?? 1, 1));
    case 'boolean':
      return true;
    case 'array':
      return Array.from({ length: num('minItems') ?? 0 }, () =>
        isObject(schema.items) ? validValue(schema.items) : null,
      );
    case 'object':
      return validArguments(schema);
    case 'null':
      return null;
    default:
      return 'x';
  }
}

function validArguments(schema: Schema): JsonObject {
  const properties = isObject(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === 'string')
    : [];
  return Object.fromEntries(
    required.map((key) => [key, isObject(properties[key]) ? validValue(properties[key]) : 'x']),
  );
}

/** Values tried in order; the first whose type the property does not allow is the wrong type. */
const wrongTypes: Json[] = [12345, 'not-a-number', true, ['x'], { x: 1 }];

/** Out-of-range values for numeric, string and array bounds. */
function boundaryCases(key: string, schema: Schema): [string, Json][] {
  const out: [string, Json][] = [];
  const num = (name: string) => (typeof schema[name] === 'number' ? (schema[name] as number) : undefined);
  const step = types(schema).includes('integer') ? 1 : 0.5;
  if (num('minimum') !== undefined) out.push([`below minimum ${key}`, num('minimum')! - step]);
  if (num('exclusiveMinimum') !== undefined) out.push([`at exclusiveMinimum ${key}`, num('exclusiveMinimum')!]);
  if (num('maximum') !== undefined) out.push([`above maximum ${key}`, num('maximum')! + step]);
  if (num('exclusiveMaximum') !== undefined) out.push([`at exclusiveMaximum ${key}`, num('exclusiveMaximum')!]);
  if (num('minLength')! > 0) out.push([`shorter than minLength ${key}`, 'x'.repeat(num('minLength')! - 1)]);
  if (num('maxLength') !== undefined && num('maxLength')! < 100_000)
    out.push([`longer than maxLength ${key}`, 'x'.repeat(num('maxLength')! + 1)]);
  const item = isObject(schema.items) ? validValue(schema.items) : null;
  if (num('minItems')! > 0) out.push([`fewer than minItems ${key}`, Array(num('minItems')! - 1).fill(item)]);
  if (num('maxItems') !== undefined && num('maxItems')! < 10_000)
    out.push([`more than maxItems ${key}`, Array(num('maxItems')! + 1).fill(item)]);
  return out;
}

/**
 * Invalid inputs built from a tool's inputSchema: missing required field,
 * wrong type, enum violation, extra field (only when additionalProperties is
 * false) and out-of-range boundary values. Each breaks exactly one rule of an
 * otherwise valid input. Only top-level properties are read.
 */
export function scanCases(tool: Tool, given: JsonObject = {}): ScanInput[] {
  const schema = isObject(tool.inputSchema) ? tool.inputSchema : {};
  const properties = isObject(schema.properties) ? schema.properties : {};
  const built = validArguments(schema);
  // Arguments from the config win over the ones built from the schema.
  const base = { ...built, ...given };
  const cases: ScanInput[] = [];
  const add = (name: string, args: JsonObject) => cases.push({ case: name, arguments: args });
  for (const key of Object.keys(built)) {
    const { [key]: _, ...rest } = base;
    add(`missing required field ${key}`, rest);
  }
  for (const [key, property] of Object.entries(properties)) {
    if (!isObject(property)) continue;
    const allowed = types(property);
    const wrong = allowed.length
      ? wrongTypes.find((value) => !allowed.some((type) => matchesType(type, value)))
      : undefined;
    if (wrong !== undefined) add(`wrong type ${key}`, { ...base, [key]: wrong });
    if (Array.isArray(property.enum) && property.enum.length) {
      const value = property.enum.every((v) => typeof v === 'number') ? -987654321 : 'not-in-enum';
      if (!property.enum.includes(value)) add(`enum violation ${key}`, { ...base, [key]: value });
    }
    for (const [name, value] of boundaryCases(key, property)) add(name, { ...base, [key]: value });
  }
  if (schema.additionalProperties === false && !('tracedojo_extra_field' in properties))
    add('extra field', { ...base, tracedojo_extra_field: true });
  return cases;
}

/** Keywords whose rules the base input does not try to satisfy. */
const UNBUILT = ['pattern', 'format', 'anyOf', 'oneOf', '$ref'];

/** The keywords in a schema that the base input may break: pattern, format, anyOf, oneOf, $ref. */
export function unbuiltKeywords(schema: Json | undefined): string[] {
  const found = new Set<string>();
  const visit = (node: Json | undefined) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!isObject(node)) return;
    for (const [key, value] of Object.entries(node)) {
      if (['const', 'enum', 'default', 'examples'].includes(key)) continue;
      if (UNBUILT.includes(key)) found.add(key);
      if (key === 'properties' && isObject(value)) Object.values(value).forEach(visit);
      else visit(value);
    }
  };
  visit(schema);
  return UNBUILT.filter((key) => found.has(key));
}

function kindOf(config: ServerConfig, tool: Tool): 'read' | 'write' {
  const declared = config.tools?.[tool.name];
  if (declared) return declared;
  return isObject(tool.annotations) && tool.annotations.readOnlyHint === true ? 'read' : 'write';
}


/** Keys sorted, so two probes compare by content, not key order. */
function canonical(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isObject(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key]!)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

/** What a case sends: bad input to a listed tool, an unknown tool name, or an unknown method. */
type Expect = 'input' | 'unknown tool' | 'unknown method';

/** HTTP statuses a server can reject bad input with. Others (401, 403, 429...) are about something else. */
const rejectionStatus = (status: number) => [200, 400, 404, 422].includes(status) || status >= 500;

const unrelated = (detail: string): Pick<ServerCase, 'verdict' | 'reason'> => ({
  verdict: 'inconclusive',
  reason: `the server refused for an unrelated reason: ${detail}, so this says nothing about how it handles the input.`,
});

/**
 * Judge one outcome of a request that should be rejected. Only a rejection
 * of the input passes: a tool result with isError, or a JSON-RPC error that
 * is not a protocol error (-32020 to -32022) and did not come with an HTTP
 * status such as 401, 403 or 429. -32601 (method not found) counts only for
 * the unknown tool and unknown method cases.
 */
function judge(outcome: Outcome, what: string, expect: Expect): Pick<ServerCase, 'verdict' | 'reason' | 'reply'> {
  switch (outcome.kind) {
    case 'reply': {
      const message = outcome.message;
      const reply = message as Json;
      const http = outcome.status !== undefined && !rejectionStatus(outcome.status) ? `HTTP ${outcome.status}` : undefined;
      const error = isObject(message.error) ? message.error : undefined;
      if (error) {
        const code = error.code as number;
        const detail = describe(outcome);
        if (http) return { ...unrelated(`${http} (${detail})`), reply };
        if (MODERN_ERRORS.has(code) || (code === -32601 && expect === 'input'))
          return { ...unrelated(detail), reply };
        return { verdict: 'pass', reply, reason: `rejected: the server answered with ${detail}.` };
      }
      const result = message.result;
      if (isObject(result) && result.isError === true)
        return http
          ? { ...unrelated(`${http} with an isError result`), reply }
          : { verdict: 'pass', reply, reason: 'rejected: the server returned a tool result with isError: true.' };
      return {
        verdict: 'fail',
        reply,
        reason: `accepted bad input: the server returned a success result for ${what}.`,
      };
    }
    case 'hang':
      return { verdict: 'fail', reason: `hang: ${describe(outcome)} for ${what}.` };
    case 'crash':
      return {
        verdict: 'fail',
        reason: `crash: ${describe(outcome)} This input took the server down.${outcome.stderr ? ` The server wrote: ${outcome.stderr}` : ''}`,
      };
    case 'bad_reply':
      return outcome.status >= 500
        ? { verdict: 'fail', reason: `crash: HTTP ${outcome.status} without a JSON-RPC reply, so the server threw instead of returning an error.` }
        : unrelated(`HTTP ${outcome.status} without a JSON-RPC reply`);
    case 'lost':
    case 'closed':
      return { verdict: 'inconclusive', reason: `${describe(outcome)}.` };
  }
}

/** Judge a valid call to a read-only tool. Only the state probe can fail it, unless it hangs or crashes. */
function judgeValid(outcome: Outcome, tool: string): Pick<ServerCase, 'verdict' | 'reason' | 'reply'> {
  if (outcome.kind === 'reply') {
    const reply = outcome.message as Json;
    const result = outcome.message.result;
    return isObject(result) && result.isError !== true
      ? { verdict: 'pass', reply, reason: 'read-only: a valid call succeeded and the state probe did not change.' }
      : {
          verdict: 'inconclusive',
          reply,
          reason: `the valid call did not succeed (${describe(outcome)}), so it cannot show whether the tool writes.`,
        };
  }
  // A valid call may simply be slow; only bad input that hangs is a finding.
  if (outcome.kind === 'hang')
    return {
      verdict: 'inconclusive',
      reason: `the valid call got no reply within ${outcome.timeoutMs} ms. If ${tool} is slow by design, raise "timeoutMs" and run again.`,
    };
  if (outcome.kind === 'crash') return judge(outcome, 'a valid input', 'input');
  if (outcome.kind === 'bad_reply' && outcome.status >= 500) return judge(outcome, 'a valid input', 'input');
  return { verdict: 'inconclusive', reason: `${describe(outcome)}.` };
}

export interface ScanOptions {
  /** Folder that relative cwd paths in the config are read against. Default: the current folder. */
  baseDir?: string;
  /** Server stderr. Default ignore. */
  stderr?: 'inherit' | 'ignore';
  /** Started with no config file (-- command or --url): hints say to write one. */
  quickStart?: boolean;
}

/**
 * Send invalid input to every tool the config allows, plus an unknown tool
 * name and an unknown method, and judge each answer. Read-only tools only,
 * unless the config sets allowWrites. With a state probe, every tool case is
 * probed: a write tool must not write on rejected input, and a read-only tool
 * gets one extra valid call and must never change the state.
 */
export async function scanServer(config: ServerConfig, options: ScanOptions = {}): Promise<ScanReport> {
  const base = resolve(options.baseDir ?? '.');
  const spec =
    'command' in config.server
      ? { ...config.server, env: expandRecord(config.server.env) }
      : { ...config.server, headers: expandRecord(config.server.headers) };
  const state = config.state;
  const stateEnv = { ...process.env, ...expandRecord(state?.env) };
  const probe = state
    ? async (): Promise<Json> => {
        const parsed: unknown = JSON.parse(
          await runStateCommand(state.probe, resolve(base, state.cwd ?? '.'), stateEnv),
        );
        if (!isObject(parsed)) throw new Error('The state probe must print one JSON object.');
        boundedJson(parsed, 100000);
        return parsed;
      }
    : undefined;

  // Start from a known state, before the server starts. Scan never resets
  // again: a write case that is accepted leaves its write behind.
  if (state?.reset) await runStateCommand(state.reset, resolve(base, state.cwd ?? '.'), stateEnv);
  const client: McpClient = await connectServer(spec, {
    timeoutMs: config.timeoutMs,
    baseDir: base,
    stderr: options.stderr,
  });
  const cases: ServerCase[] = [];
  const skipped: ScanReport['skipped'] = [];
  /** Set when the server could not be restarted; later cases are inconclusive. */
  let down: string | undefined;

  // After a crash or a hang, start a fresh connection so one bad input does not poison the rest.
  const recover = async (outcome: Outcome) => {
    if (outcome.kind !== 'crash' && outcome.kind !== 'hang') return;
    try {
      await client.reconnect({ graceMs: 0 });
      // The 2026-07-28 era has no handshake, so ask whether the server is still there.
      if (client.era === 'modern') {
        const alive = await client.request('server/discover');
        if (alive.kind === 'crash' || alive.kind === 'closed') throw new Error(describe(alive));
      }
    } catch (error) {
      down = error instanceof Error ? error.message : String(error);
      if ('url' in spec) down += ' TraceDojo did not start this server, so start it again and rerun.';
    }
  };

  const attempt = async (
    tool: string,
    name: string,
    what: string,
    send: () => Promise<Outcome>,
    /** Probe around the call: a write tool must not write on rejected input, a read tool must never write. */
    stateKind: 'read' | 'write' | undefined,
    expect: Expect | 'valid' = 'input',
  ): Promise<Outcome | undefined> => {
    const checkState = !!stateKind && !!probe;
    if (down) {
      cases.push({
        check: 'scan',
        tool,
        case: name,
        verdict: 'inconclusive',
        reason: `The server could not be restarted after an earlier failure: ${down}`,
      });
      return;
    }
    let stateBefore: Json | undefined;
    try {
      if (checkState) stateBefore = await probe!();
    } catch (error) {
      cases.push({ check: 'scan', tool, case: name, verdict: 'inconclusive', reason: (error as Error).message });
      return;
    }
    const outcome = await send();
    if (expect === 'valid' && !probe) {
      // No probe: the valid call only tests the base input. Record it only if it crashed or got no reply.
      const judged = judgeValid(outcome, tool);
      if (judged.verdict === 'fail' || outcome.kind === 'hang') cases.push({ check: 'scan', tool, case: name, ...judged, sent: outcome.sent as Json });
      await recover(outcome);
      return outcome;
    }
    const judged = expect === 'valid' ? judgeValid(outcome, tool) : judge(outcome, what, expect);
    const entry: ServerCase = { check: 'scan', tool, case: name, ...judged, sent: outcome.sent as Json };
    if (checkState) {
      try {
        const stateAfter = await probe!();
        entry.stateBefore = stateBefore;
        entry.stateAfter = stateAfter;
        if (canonical(stateAfter) !== canonical(stateBefore!)) {
          if (stateKind === 'read')
            Object.assign(entry, {
              verdict: 'fail',
              reason: `read-only tool changed state: the state probe changed after ${what}, but ${tool} is marked read-only.${judged.verdict === 'fail' ? ` Also ${judged.reason}` : ''}`,
            });
          else if (judged.verdict === 'pass')
            Object.assign(entry, {
              verdict: 'fail',
              reason: `wrote on rejected input: the server ${judged.reason.replace(/^rejected: the server /, '').replace(/\.$/, '')}, but the state probe changed.`,
            });
          else entry.reason += ' The state probe also changed.';
        }
      } catch (error) {
        entry.verdict = entry.verdict === 'fail' ? 'fail' : 'inconclusive';
        entry.reason += ` The state probe failed afterwards: ${(error as Error).message}`;
      }
    }
    cases.push(entry);
    await recover(outcome);
    return outcome;
  };

  try {
    const tools = await client.listTools();
    for (const { tool, reason } of client.rejectedTools)
      skipped.push({ tool, reason: `invalid tool definition, left out as the spec requires: ${reason}` });
    const unlisted = Object.keys(config.scan?.tools ?? {}).filter((name) => !tools.some((tool) => tool.name === name));
    if (unlisted.length)
      throw new Error(
        `scan.tools names ${unlisted.join(', ')}, which the server does not list. Its tools are: ${tools.map((tool) => tool.name).sort().join(', ')}.`,
      );
    for (const tool of [...tools].sort((a, b) => a.name.localeCompare(b.name))) {
      const kind = kindOf(config, tool);
      if (kind === 'write' && !config.allowWrites) {
        skipped.push({
          tool: tool.name,
          reason: options.quickStart
            ? 'write tool; write a config with "allowWrites": true for a sandbox to scan it'
            : 'write tool; set "allowWrites": true in a sandbox to scan it',
        });
        continue;
      }
      const schema = isObject(tool.inputSchema) ? tool.inputSchema : {};
      const given = config.scan?.tools[tool.name]?.arguments as JsonObject | undefined;
      const args = { ...validArguments(schema), ...given };
      // Each bad-input case breaks one rule of this base input, so a rejection
      // only means something if the base input is accepted. A read-only tool
      // gets the base input first; with a probe, that call must also leave the
      // state as it was. A write tool is not called with it, since it would write.
      let refused: string | undefined;
      if (kind === 'read') {
        const outcome = await attempt(tool.name, 'valid input', 'a valid call', () => client.callTool(tool.name, args), 'read', 'valid');
        // Only a real rejection of the input counts; an unrelated refusal (401, 429...) shows on each case.
        if (outcome && judge(outcome, 'a valid input', 'input').verdict === 'pass') refused = describe(outcome);
      }
      // With arguments from the config, the base input is the user's, not built.
      const unbuilt = kind === 'write' && !given ? unbuiltKeywords(schema) : [];
      for (const input of scanCases(tool, given)) {
        if (refused) {
          cases.push({
            check: 'scan',
            tool: tool.name,
            case: input.case,
            verdict: 'inconclusive',
            reason: `could not build a valid input: ${tool.name} refused the base input ${JSON.stringify(args)} (${refused}), so a rejection here would not show which rule the server checked. Give ${tool.name} a valid input in "scan": { "tools": { "${tool.name}": { "arguments": {...} } } }.`,
          });
          continue;
        }
        const before = cases.length;
        await attempt(
          tool.name,
          input.case,
          `the "${input.case}" input`,
          () => client.callTool(tool.name, input.arguments),
          kind,
        );
        const entry = cases[before];
        if (unbuilt.length && entry?.verdict === 'pass')
          entry.reason += ` Note: the schema uses ${unbuilt.join(', ')}, which the base input TraceDojo builds does not follow, so the server may have refused the base input rather than this case.`;
      }
    }
    const unknown = 'tracedojo_unknown_tool';
    await attempt(unknown, 'unknown tool', 'a tool name the server does not list', () => client.callTool(unknown, {}), undefined, 'unknown tool');
    await attempt('(server)', 'unknown method', 'a method the server does not have', () => client.request('tracedojo/unknown_method', {}), undefined, 'unknown method');
  } finally {
    await client.close({ graceMs: 0 }).catch(() => undefined);
  }

  const info = client.serverInfo;
  return {
    schemaVersion: 'server-report/1',
    id: config.id,
    server: {
      era: client.era ?? 'legacy',
      protocolVersion: client.protocolVersion,
      ...(isObject(info) && typeof info.name === 'string' ? { name: info.name } : {}),
    },
    cases,
    skipped,
  };
}

const PROBES = new Set(['tracedojo_unknown_tool', '(server)']);

/** True when no tool the server listed got a case: every one was skipped, or none were listed. */
export function noToolScanned(report: ScanReport): boolean {
  return !report.cases.some((c) => !PROBES.has(c.tool));
}

/** serverExitCode, except a scan that checked no listed tool is inconclusive (3), not a pass. */
export function scanExitCode(report: ScanReport): 0 | 1 | 3 {
  const code = serverExitCode(report);
  return code === 0 && noToolScanned(report) ? 3 : code;
}

/** Plain text for a scan: every case, then the tools left out and why. */
export function formatScanReport(report: ScanReport): string {
  let text = formatServerReport(report);
  if (noToolScanned(report))
    text += `No listed tool was scanned: ${report.skipped.length} skipped. Only the unknown tool and unknown method cases ran.\n`;
  const writes = report.skipped.filter((s) => s.reason.startsWith('write tool'));
  const quick = writes.some((s) => s.reason.includes('write a config'));
  if (writes.length)
    text += `Skipped write tools (${quick ? 'write a config with "allowWrites": true for a sandbox' : 'set "allowWrites": true in a sandbox'} to scan them): ${writes
      .map((s) => s.tool)
      .join(', ')}.\n`;
  for (const s of report.skipped) if (!writes.includes(s)) text += `Skipped ${s.tool}: ${s.reason}.\n`;
  return text;
}

function parseScanArgs(argv: string[]) {
  const dash = argv.indexOf('--');
  const head = dash < 0 ? argv : argv.slice(0, dash);
  const command = dash < 0 ? [] : argv.slice(dash + 1);
  const options: { out?: string; url?: string } = {};
  const positionals: string[] = [];
  for (let i = 0; i < head.length; i++) {
    const arg = head[i]!;
    if (arg === '--out' || arg === '--url') {
      const value = head[++i];
      if (!value) throw new Error(`${arg} needs a value.`);
      options[arg === '--out' ? 'out' : 'url'] = value;
    } else if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}.`);
    else positionals.push(arg);
  }
  const sources = [positionals.length > 0, command.length > 0, !!options.url].filter(Boolean).length;
  if (sources !== 1 || positionals.length > 1)
    throw new Error('Give one of: a config file, -- <server command...>, or --url <url>.');
  return { ...options, configPath: positionals[0], command };
}

export const runScan: ServerHandler = async (argv) => {
  let args: ReturnType<typeof parseScanArgs>;
  let config: ServerConfig;
  let baseDir = process.cwd();
  if (argv.includes('--help') || argv.includes('-h')) {
    const dash = argv.indexOf('--');
    const help = Math.max(argv.indexOf('--help'), argv.indexOf('-h'));
    if (dash < 0 || help < dash) {
      console.log(scanUsage);
      return 0;
    }
  }
  try {
    args = parseScanArgs(argv);
    if (args.configPath) {
      const path = resolve(args.configPath);
      config = parseServerConfig(JSON.parse(await readFile(path, 'utf8')));
      baseDir = dirname(path);
    } else
      config = parseServerConfig({
        schemaVersion: 'server/1',
        id: 'scan',
        server: args.url ? { url: args.url } : { command: args.command },
      });
  } catch (error) {
    const config = serverConfigError(error);
    console.error(config ?? `${error instanceof Error ? error.message : String(error)}\n${scanUsage}`);
    return BAD_INPUT;
  }
  const out = await reserveOut(args.out);
  if (typeof out === 'string') {
    console.error(out);
    return BAD_INPUT;
  }
  let report: ScanReport;
  try {
    report = await scanServer(config, { baseDir, stderr: 'ignore', quickStart: !args.configPath });
  } catch (error) {
    await out?.release();
    console.error(error instanceof Error ? error.message : String(error));
    return BAD_INPUT;
  }
  process.stdout.write(formatScanReport(report));
  await out?.save(report);
  return scanExitCode(report);
};
