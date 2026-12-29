// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { boundedJson, stableJson, type Json } from '../schema.js';
import { expandRecord, type ProxyServer } from '../proxy/config.js';
import { connectServer, describe, type McpClient, type Outcome } from './client.js';
import { parseServerConfig, serverConfigError, type ServerConfig } from './config.js';
import { openState } from './state.js';
import {
  BAD_INPUT,
  formatServerReport,
  reserveOut,
  serverExitCode,
  type ServerCase,
  type ServerHandler,
  type ServerReport,
} from './report.js';

export interface CompareRule {
  /** Paths left out of the default comparison. `*` matches any key or index. */
  ignore?: string[];
  /** Paths compared in full, on top of the default. `*` matches any key or index. */
  compare?: string[];
  /** Count a refused retry that left exactly one write as a pass. */
  refusedIsDuplicate?: boolean;
}

export interface Difference {
  pointer: string;
  /**
   * length: an array's length. size: how many entries a map had (an object
   * whose keys differ between the two states, such as one keyed by generated
   * IDs). number: a number. value: a compared path in full, or, inside a map,
   * the sorted numbers found at one path across all its entries.
   */
  kind: 'length' | 'size' | 'number' | 'value';
  once?: Json;
  after?: Json;
}

const isObject = (value: unknown): value is { [key: string]: Json } =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const escape = (key: string) => key.replace(/~/g, '~0').replace(/\//g, '~1');
const toPointer = (path: string[]) => path.map((key) => `/${escape(key)}`).join('');
export const parsePointer = (pointer: string) =>
  pointer
    .split('/')
    .slice(1)
    .map((key) => key.replace(/~1/g, '/').replace(/~0/g, '~'));
export const matches = (pattern: string[], path: string[]) =>
  pattern.length <= path.length && pattern.every((key, i) => key === '*' || key === path[i]);

type Measure = { kind: 'length' | 'number'; value: number };

/** Every array length and number under a value, keyed by path from `at`. */
function measure(state: Json, ignore: string[][], at: string[] = []) {
  const found = new Map<string, Measure & { path: string[] }>();
  const walk = (value: Json, path: string[]) => {
    if (ignore.some((pattern) => matches(pattern, path))) return;
    if (Array.isArray(value)) {
      found.set(toPointer(path), { kind: 'length', value: value.length, path });
      value.forEach((item, i) => walk(item, [...path, String(i)]));
    } else if (isObject(value)) {
      for (const [key, item] of Object.entries(value)) walk(item, [...path, key]);
    } else if (typeof value === 'number') {
      found.set(toPointer(path), { kind: 'number', value, path });
    }
  };
  walk(state, at);
  return found;
}

/**
 * For a map's entries: the sorted numbers (and array lengths) found at each
 * path inside the entries, with the entry key written as `*`.
 */
function profile(map: { [key: string]: Json }, path: string[], ignore: string[][]) {
  const found = new Map<string, number[]>();
  for (const [key, entry] of Object.entries(map))
    for (const { kind, value, path: at } of measure(entry, ignore, [...path, key]).values()) {
      const pointer = `${toPointer([...path, '*', ...at.slice(path.length + 1)])}${kind === 'length' ? '#length' : ''}`;
      found.set(pointer, [...(found.get(pointer) ?? []), value]);
    }
  for (const values of found.values()) values.sort((a, b) => a - b);
  return found;
}

/** The values at every concrete path a pattern matches. */
function select(state: Json, pattern: string[]) {
  const found = new Map<string, Json>();
  const walk = (value: Json, path: string[]) => {
    if (path.length === pattern.length) return void found.set(toPointer(path), value);
    const key = pattern[path.length]!;
    const children: [string, Json][] = Array.isArray(value)
      ? value.map((item, i) => [String(i), item])
      : isObject(value)
        ? Object.entries(value)
        : [];
    for (const [child, item] of children)
      if (key === '*' || key === child) walk(item, [...path, child]);
  };
  walk(state, []);
  return found;
}

const sameKeys = (a: { [key: string]: Json }, b: { [key: string]: Json }) => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key));
};

/**
 * Compare a run's state with the state after one call. By default every array
 * length and every number counts, minus `ignore`; `compare` paths count in full.
 * An object whose keys differ between the two states is a map keyed by
 * generated IDs: its entry count is compared, and the numbers inside its
 * entries are compared as sorted lists, so new IDs alone never differ.
 * Length and size differences come first.
 */
export function compareStates(
  once: Json,
  after: Json,
  rule: CompareRule,
): { checked: number; differences: Difference[] } {
  const ignore = (rule.ignore ?? []).map(parsePointer);
  const differences: Difference[] = [];
  let checked = 0;
  const add = (pointer: string, kind: Difference['kind'], x?: Json, y?: Json) =>
    differences.push({
      pointer,
      kind,
      ...(x === undefined ? {} : { once: x }),
      ...(y === undefined ? {} : { after: y }),
    });
  const walk = (x: Json | undefined, y: Json | undefined, path: string[]) => {
    if (ignore.some((pattern) => matches(pattern, path))) return;
    if (isObject(x) && isObject(y)) {
      if (sameKeys(x, y)) {
        for (const key of Object.keys(x)) walk(x[key], y[key], [...path, key]);
        return;
      }
      const pointer = toPointer(path);
      checked++;
      const a = Object.keys(x).length;
      const b = Object.keys(y).length;
      if (a !== b) add(pointer, 'size', a, b);
      const p = profile(x, path, ignore);
      const q = profile(y, path, ignore);
      for (const key of new Set([...p.keys(), ...q.keys()])) {
        checked++;
        const left = p.get(key);
        const right = q.get(key);
        if (JSON.stringify(left) !== JSON.stringify(right))
          add(key.replace(/#length$/, ''), 'value', left, right);
      }
      return;
    }
    if (Array.isArray(x) && Array.isArray(y)) {
      checked++;
      if (x.length !== y.length) add(toPointer(path), 'length', x.length, y.length);
      for (let i = 0; i < Math.max(x.length, y.length); i++) walk(x[i], y[i], [...path, String(i)]);
      return;
    }
    // Different shapes, a missing side, or leaves: measure each side.
    const a = x === undefined ? new Map() : measure(x, ignore, path);
    const b = y === undefined ? new Map() : measure(y, ignore, path);
    for (const pointer of new Set([...a.keys(), ...b.keys()])) {
      checked++;
      const left = a.get(pointer);
      const right = b.get(pointer);
      if (left?.kind !== right?.kind || left?.value !== right?.value)
        add(pointer, (left ?? right)!.kind, left?.value, right?.value);
    }
  };
  walk(once, after, []);
  for (const pattern of (rule.compare ?? []).map(parsePointer)) {
    const x = select(once, pattern);
    const y = select(after, pattern);
    for (const pointer of new Set([...x.keys(), ...y.keys()])) {
      checked++;
      const left = x.get(pointer);
      const right = y.get(pointer);
      if (left === undefined || right === undefined || stableJson(left) !== stableJson(right))
        add(pointer, 'value', left, right);
    }
  }
  const counts = (d: Difference) => Number(d.kind === 'length' || d.kind === 'size');
  differences.sort((p, q) => counts(q) - counts(p));
  return { checked, differences };
}

/**
 * Text the retry itself changed: string values present on only one side of
 * the state just before the retry and the state after it, in the same run. The default
 * comparison leaves strings out, so a retry that only rewrote text would
 * otherwise look like one call. `ignore` and `compare` paths are left out.
 */
export function textChanged(before: Json, after: Json, rule: CompareRule): string[] {
  const skip = [...(rule.ignore ?? []), ...(rule.compare ?? [])].map(parsePointer);
  const strings = (state: Json) => {
    const found: [string, string][] = [];
    const walk = (value: Json, path: string[]) => {
      if (skip.some((pattern) => matches(pattern, path))) return;
      if (typeof value === 'string') found.push([toPointer(path), value]);
      else if (Array.isArray(value)) value.forEach((item, i) => walk(item, [...path, String(i)]));
      else if (isObject(value)) for (const [key, item] of Object.entries(value)) walk(item, [...path, key]);
    };
    walk(state, []);
    return found;
  };
  // Match by value, not by path: a probe may key the same rows by fresh IDs every time.
  const left = new Map<string, string[]>();
  for (const [pointer, value] of strings(before)) left.set(value, [...(left.get(value) ?? []), pointer]);
  const changed: string[] = [];
  for (const [pointer, value] of strings(after)) {
    const same = left.get(value);
    if (same?.length) same.pop();
    else changed.push(pointer);
  }
  for (const pointers of left.values()) changed.push(...pointers);
  return [...new Set(changed)].sort();
}

const items = (n: number) => `${n} item${n === 1 ? '' : 's'}`;
const entries = (n: number) => `${n} entr${n === 1 ? 'y' : 'ies'}`;
const shown = (pointer: string) => pointer || 'the state';
const counted = (kind: Difference['kind'], n: number) => (kind === 'size' ? entries(n) : items(n));

/** "After one call /charges had 1 item. After a lost reply and a retry it had 2." */
export function differenceSentence(difference: Difference, run: string): string {
  const { pointer, kind, once, after } = difference;
  const isCount = kind === 'length' || kind === 'size';
  const before =
    once === undefined
      ? 'was missing'
      : isCount
        ? `had ${counted(kind, once as number)}`
        : `was ${JSON.stringify(once)}`;
  const now =
    after === undefined
      ? 'it was missing'
      : isCount
        ? once === undefined
          ? `it had ${counted(kind, after as number)}`
          : `it had ${after as number}`
        : `it was ${JSON.stringify(after)}`;
  return `After one call ${shown(pointer)} ${before}. After ${run} and a retry ${now}.`;
}

/** "After one call and after a lost reply and a retry, /charges had 1 item." */
function sameSentence(effect: Difference, run: string): string {
  const value = effect.after;
  const now =
    value === undefined
      ? 'was missing'
      : effect.kind === 'length' || effect.kind === 'size'
        ? `had ${counted(effect.kind, value as number)}`
        : `was ${JSON.stringify(value)}`;
  return `After one call and after ${run} and a retry, ${shown(effect.pointer)} ${now}.`;
}

/** Differences that a longer or shorter array, or a bigger or smaller map, already explains are left out. */
function unexplained(differences: Difference[]): Difference[] {
  const resized = differences.filter((d) => d.kind === 'length' || d.kind === 'size');
  return differences.filter(
    (d) =>
      !resized.some((r) => {
        if (r === d || !d.pointer.startsWith(`${r.pointer}/`)) return false;
        const next = d.pointer.slice(r.pointer.length + 1).split('/')[0]!;
        if (r.kind === 'size') return next === '*';
        const index = Number(next);
        return index >= Math.min((r.once as number) ?? 0, (r.after as number) ?? 0);
      }),
  );
}

function verdictReason(differences: Difference[], run: string): string {
  const shownDiffs = unexplained(differences);
  const first = differenceSentence(shownDiffs[0]!, run);
  const rest = shownDiffs.slice(1).map((d) => shown(d.pointer));
  if (!rest.length) return first;
  const listed = rest.slice(0, 5).join(', ') + (rest.length > 5 ? ', ...' : '');
  return `${first} ${rest.length} other value${rest.length === 1 ? '' : 's'} also differed: ${listed}.`;
}


/** A reply that carries a result without isError. */
const succeeded = (outcome: Outcome) =>
  outcome.kind === 'reply' &&
  isObject(outcome.message.result) &&
  outcome.message.result.isError !== true;

const replyOf = (outcome: Outcome): Json =>
  outcome.kind === 'reply' || outcome.kind === 'lost'
    ? (outcome.message as Json)
    : { [outcome.kind]: describe(outcome) };

export interface RetryOptions {
  /** Folder that relative commands and cwd values are read against. */
  baseDir: string;
  /** Server stderr. Default ignore. */
  stderr?: 'inherit' | 'ignore';
}

/**
 * For each tool in `retry.tools`: reset, call once, probe. Then the same call
 * after a lost reply and after a dropped connection, each with a resend, and
 * compare each probe with the one-call state.
 */
export async function runRetryCheck(
  config: ServerConfig,
  options: RetryOptions,
): Promise<ServerReport> {
  const base = resolve(options.baseDir);
  const tools = Object.entries(config.retry?.tools ?? {});
  const spec: ProxyServer =
    'command' in config.server
      ? { ...config.server, env: expandRecord(config.server.env) }
      : { ...config.server, headers: expandRecord(config.server.headers) };
  const client = await connectServer(spec, {
    timeoutMs: config.timeoutMs,
    baseDir: base,
    stderr: options.stderr ?? 'ignore',
  });
  const name =
    isObject(client.serverInfo) && typeof client.serverInfo.name === 'string'
      ? client.serverInfo.name
      : undefined;
  const report: ServerReport = {
    schemaVersion: 'server-report/1',
    id: config.id,
    server: { era: client.era!, protocolVersion: client.protocolVersion, ...(name ? { name } : {}) },
    cases: [],
  };
  const runs = [
    { case: 'lost reply', label: 'a lost reply' },
    { case: 'dropped connection', label: 'a dropped connection' },
  ] as const;
  const state = openState(config, base);
  try {
    if (!state?.reset) {
      const reason = state
        ? 'No state.reset command, so every run would start from a different state. Add state.reset.'
        : 'No state, so TraceDojo cannot see what the calls changed. Add "state": { "sqlite": "your.db" }, or state.probe and state.reset commands.';
      for (const [tool] of tools)
        for (const run of runs)
          report.cases.push({ check: 'retry', tool, case: run.case, verdict: 'inconclusive', reason });
      return report;
    }
    const probe = (): Promise<Json> => state.probe();
    /**
     * A fresh server (stdio) or connection (HTTP) on a freshly reset state. The
     * old server stops first, so nothing it writes on shutdown survives the reset.
     */
    const fresh = async () => {
      await client.close({ graceMs: 0 });
      await state.reset!();
      await client.open();
    };
    /**
     * Probe until the state differs from the reset state, for up to the
     * timeout: a dropped call may still be running on the server.
     */
    const landed = async (reset: Json, rule: CompareRule) => {
      const deadline = Date.now() + config.timeoutMs;
      for (;;) {
        const now = await probe();
        if (compareStates(reset, now, rule).differences.length) return { state: now, landed: true };
        if (Date.now() >= deadline) return { state: now, landed: false };
        await new Promise((done) => setTimeout(done, 100));
      }
    };

    const stopped = (error: unknown) =>
      `stopped with an error: ${error instanceof Error ? error.message : String(error)}`;
    for (const [tool, rule] of tools) {
      try {
        await checkTool(tool, rule);
      } catch (error) {
        // Record what was not checked and go on with the next tool.
        const done = new Set(report.cases.filter((c) => c.tool === tool).map((c) => c.case));
        for (const run of runs)
          if (!done.has(run.case))
            report.cases.push({
              check: 'retry',
              tool,
              case: run.case,
              verdict: 'inconclusive',
              reason: `The check for ${tool} ${stopped(error)}`,
            });
      }
    }
    return report;

    async function checkTool(tool: string, rule: NonNullable<ServerConfig['retry']>['tools'][string]) {
      const args = rule.arguments as Json;
      await fresh();
      const start = await probe();
      const first = await client.callTool(tool, args);
      if (!succeeded(first)) {
        report.cases.push({
          check: 'retry',
          tool,
          case: 'once',
          verdict: 'inconclusive',
          reason: `The first call did not succeed (${describe(first)}), so there is no one-call state to compare. Check retry.tools.${tool}.arguments.`,
          sent: first.sent as Json,
          reply: replyOf(first),
        });
        return;
      }
      const once = await probe();
      const effect = compareStates(start, once, rule);
      if (!effect.differences.length) {
        // Strings are not compared by default, so a write of text alone shows nothing to count.
        const text = [...new Set(textChanged(start, once, rule))];
        const columns = [
          ...new Set(text.map((path) => toPointer(parsePointer(path).map((key) => (/^\d+$/.test(key) ? '*' : key))))),
        ];
        const reason = text.length
          ? `One call changed only text, at ${text.slice(0, 3).join(', ')}${text.length > 3 ? ` and ${text.length - 3} more` : ''}, and text is not compared by default, so a second write would not show. Add "compare": ${JSON.stringify(columns.slice(0, 3))} to retry.tools.${tool}.`
          : state!.kind === 'sqlite'
            ? `One call changed no table (${effect.checked} values checked), so a second write would not show either. Check that state.sqlite names the file ${tool} writes to.`
            : `One call changed nothing the probe shows (${effect.checked} values checked), so a second write would not show either. Add compare paths, or a probe that shows what ${tool} writes.`;
        for (const run of runs)
          report.cases.push({
            check: 'retry',
            tool,
            case: run.case,
            verdict: 'inconclusive',
            reason,
            sent: first.sent as Json,
            reply: replyOf(first),
            stateBefore: start,
            stateAfter: once,
          });
        return;
      }

      // A SQLite probe shows whole rows, timestamps and random numbers included.
      // Whatever differs between two identical one-call runs is noise, not a retry.
      const noise = state!.kind === 'sqlite' ? await noisePaths() : [];
      if (noise.length) rule = { ...rule, ignore: [...(rule.ignore ?? []), ...noise] };

      async function noisePaths() {
        await fresh();
        if (!succeeded(await client.callTool(tool, args))) return [];
        const again = await probe();
        const paths = compareStates(once, again, rule).differences.map((d) =>
          toPointer(parsePointer(d.pointer).map((key) => (/^\d+$/.test(key) ? '*' : key))),
        );
        return [...new Set(paths)];
      }

      for (const run of runs) {
        try {
          await checkRun(run);
        } catch (error) {
          report.cases.push({
            check: 'retry',
            tool,
            case: run.case,
            verdict: 'inconclusive',
            reason: `The ${run.case} run ${stopped(error)}`,
          });
        }
      }

      async function checkRun(run: (typeof runs)[number]) {
        await fresh();
        const reset = await probe();
        // lost reply: the server answers and the reply is thrown away.
        // dropped connection: the connection is cut once the request is written.
        const first =
          run.case === 'lost reply'
            ? await client.callTool(tool, args, { dropReply: true })
            : await client.callToolThenDrop(tool, args, { waitMs: config.timeoutMs });
        const base = { check: 'retry' as const, tool, case: run.case };
        const firstEvidence = { firstReply: replyOf(first), stateReset: reset };
        const firstOk =
          first.kind === 'closed' ||
          (first.kind === 'lost' && isObject(first.message.result) && first.message.result.isError !== true);
        if (!firstOk) {
          report.cases.push({
            ...base,
            verdict: 'inconclusive',
            reason: `The first call before the retry did not go through (${describe(first)}), so the retry proves nothing.`,
            sent: first.sent as Json,
            reply: replyOf(first),
            ...firstEvidence,
          });
          return;
        }
        const seen = await landed(reset, rule);
        if (!seen.landed) {
          report.cases.push({
            ...base,
            verdict: 'inconclusive',
            reason: `After ${run.label} the first call never showed in the state probe (waited ${config.timeoutMs} ms), so a retry would only be a first call. This run cannot tell whether a retried ${tool} applies once.`,
            sent: first.sent as Json,
            ...firstEvidence,
            stateBeforeRetry: seen.state,
          });
          return;
        }
        if (first.kind === 'closed') await client.open();
        const retry = await client.callTool(tool, args);
        const after = await probe();
        const evidence = {
          sent: retry.sent as Json,
          reply: replyOf(retry),
          ...firstEvidence,
          stateBefore: once,
          stateBeforeRetry: seen.state,
          stateAfter: after,
        };
        if (retry.kind !== 'reply') {
          report.cases.push({
            ...base,
            verdict: 'fail',
            reason: `After ${run.label} the retry got no answer: ${describe(retry)}.`,
            ...evidence,
          });
          return;
        }
        const { checked, differences } = compareStates(once, after, rule);
        // A refused retry that wrote nothing looks like one call, but proves nothing.
        const refused = !succeeded(retry);
        if (!differences.length && refused && !rule.refusedIsDuplicate) {
          report.cases.push({
            ...base,
            verdict: 'inconclusive',
            reason: `After ${run.label} the retry was refused: ${describe(retry)}. A refused retry cannot show whether a retried ${tool} applies once. If this refusal is how your server answers a duplicate, set "refusedIsDuplicate": true for ${tool}.`,
            ...evidence,
          });
          return;
        }
        // Strings are not compared, so a retry that only rewrote text looks like one call.
        const text = differences.length ? [] : textChanged(seen.state, after, rule);
        if (text.length) {
          const more = text.length > 3 ? ` and ${text.length - 3} more` : '';
          report.cases.push({
            ...base,
            verdict: 'inconclusive',
            reason: `After ${run.label} the retry changed text at ${text.slice(0, 3).join(', ')}${more}, which the default comparison leaves out. Add ${text.length === 1 ? 'it' : 'them'} to compare to check ${text.length === 1 ? 'it' : 'them'}, or to ignore if ${text.length === 1 ? 'it changes' : 'they change'} on every call.`,
            ...evidence,
          });
          return;
        }
        const mine = (rule.ignore ?? []).filter((path) => !noise.includes(path));
        const ignored =
          (mine.length ? `, ignoring ${mine.join(', ')}` : '') +
          (noise.length
            ? `, leaving out ${noise.join(', ')}, which differ${noise.length === 1 ? 's' : ''} between two identical calls`
            : '');
        const keys = isObject(once) ? Object.keys(once).sort() : [];
        const listed = keys.slice(0, 12).join(', ') + (keys.length > 12 ? ', ...' : '');
        const watched = !keys.length
          ? ''
          : state!.kind === 'sqlite'
            ? ` Every table was read: ${listed}.`
            : ` The probe showed: ${listed}. A write anywhere else is not seen.`;
        const what = rule.compare?.length ? 'array lengths, numbers and compared paths' : 'array lengths and numbers';
        const caseResult: ServerCase = differences.length
          ? { ...base, verdict: 'fail', reason: verdictReason(differences, run.label), ...evidence }
          : {
              ...base,
              verdict: 'pass',
              reason: `${sameSentence(effect.differences[0]!, run.label)} ${
                checked
                  ? `All ${checked} values checked matched (${what}${ignored}).`
                  : `The state had no ${what} to check${ignored}; its keys matched and the retry changed no text.`
              }${watched}${
                refused
                  ? ` The retry was refused (${describe(retry)}), which refusedIsDuplicate counts as the server's answer to a duplicate.`
                  : ''
              }`,
              ...evidence,
            };
        report.cases.push(caseResult);
      }
    }
  } finally {
    await client.close({ graceMs: 0 });
    await state?.close().catch(() => undefined);
  }
}

const retryUsage = `Use: tracedojo server retry config.json [--out report.json]
  The config needs retry.tools and a state: a SQLite file, or probe and reset commands.
  Setup: https://tracedojo.com/docs#test-your-mcp-server`;

export const runRetry: ServerHandler = async (argv) => {
  let path: string;
  let out: string | undefined;
  let config: ServerConfig;
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(retryUsage);
    return 0;
  }
  try {
    const { positionals, values } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { out: { type: 'string' } },
    });
    if (positionals.length !== 1) throw new Error('One config file.');
    path = resolve(positionals[0]!);
    out = values.out;
    config = parseServerConfig(JSON.parse(await readFile(path, 'utf8')));
  } catch (error) {
    console.error(serverConfigError(error) ?? retryUsage);
    return BAD_INPUT;
  }
  if (!Object.keys(config.retry?.tools ?? {}).length) {
    console.error('Add a retry section that lists write tools and their exact arguments.');
    console.error(retryUsage);
    return BAD_INPUT;
  }
  const reserved = await reserveOut(out);
  if (typeof reserved === 'string') {
    console.error(reserved);
    return BAD_INPUT;
  }
  let report: ServerReport;
  try {
    report = await runRetryCheck(config, { baseDir: dirname(path) });
  } catch (error) {
    await reserved?.release();
    console.error(error instanceof Error ? error.message : String(error));
    return BAD_INPUT;
  }
  process.stdout.write(formatServerReport(report));
  await reserved?.save(report);
  return serverExitCode(report);
};
