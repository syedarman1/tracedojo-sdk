// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { randomUUID } from 'node:crypto';
import { mkdir, open, unlink } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import type { Json } from '../schema.js';
import type { Era } from './client.js';

export type ServerVerdict = 'pass' | 'fail' | 'inconclusive';

/** One input sent to one tool, and what it proved. */
export interface ServerCase {
  check: 'scan' | 'retry';
  tool: string;
  /** What was tried, such as "missing required field amount" or "lost reply". */
  case: string;
  verdict: ServerVerdict;
  /** Why, in a sentence a stranger can check against sent and reply. */
  reason: string;
  sent?: Json;
  reply?: Json;
  /**
   * The probe before and after what the case tested. For a scan case: right
   * before and after the call. For a retry run: stateBefore is the state after
   * exactly one call from the reset state, the one-call state the run is
   * compared with; stateAfter is the state after the lost first call and the retry.
   */
  stateBefore?: Json;
  stateAfter?: Json;
  /** Retry runs: the probe right after state.reset, before any call. */
  stateReset?: Json;
  /** Retry runs: the probe after the first call was lost, before the retry. */
  stateBeforeRetry?: Json;
  /** Retry runs: what came back for the first call, including a reply that was thrown away. */
  firstReply?: Json;
}

export interface ServerReport {
  schemaVersion: 'server-report/1';
  id: string;
  server: { era: Era; protocolVersion: string; name?: string };
  cases: ServerCase[];
}

/**
 * A `tracedojo server <init|scan|retry|demo>` handler. It gets the arguments after
 * the subcommand and returns the exit code (see serverExitCode and BAD_INPUT).
 */
export type ServerHandler = (argv: string[]) => Promise<number>;

/** Exit code for invalid input (bad config or arguments). */
export const BAD_INPUT = 2;

/** 0 every case passed, 1 any failed, 3 nothing failed but something was inconclusive (or nothing ran). */
export function serverExitCode(report: { cases: { verdict: ServerVerdict }[] }): 0 | 1 | 3 {
  if (report.cases.some((c) => c.verdict === 'fail')) return 1;
  if (!report.cases.length || report.cases.some((c) => c.verdict === 'inconclusive'))
    return 3;
  return 0;
}

const label = { pass: 'PASS', fail: 'FAIL', inconclusive: 'INCONCLUSIVE' };

/** Plain text: every case with its input, reply and reason, then a count. */
export function formatServerReport(report: ServerReport): string {
  const lines = [
    `${report.id}: ${report.server.name ?? 'MCP server'} (${report.server.era}, ${report.server.protocolVersion})`,
  ];
  let previous: ServerCase | undefined;
  for (const c of report.cases) {
    lines.push(`${label[c.verdict].padEnd(12)} ${c.check} ${c.tool} ${c.case}`);
    // A tool whose cases all stop for one reason says it once.
    const repeated = previous?.tool === c.tool && previous.verdict === c.verdict && previous.reason === c.reason;
    lines.push(repeated ? '  Same reason as the case above.' : `  ${c.reason}`);
    previous = c;
    if (c.sent !== undefined) lines.push(`  sent: ${JSON.stringify(c.sent)}`);
    if (c.reply !== undefined) lines.push(`  reply: ${JSON.stringify(c.reply)}`);
  }
  const count = (verdict: ServerVerdict) =>
    report.cases.filter((c) => c.verdict === verdict).length;
  lines.push(
    `${count('pass')} passed, ${count('fail')} failed, ${count('inconclusive')} inconclusive.`,
  );
  return lines.join('\n') + '\n';
}

/** A reserved --out file: written once with save(), or removed with release() if the check never finished. */
export interface ReservedOut {
  save(report: object): Promise<void>;
  release(): Promise<void>;
}

/**
 * Reserve an --out path before the check runs, as test and proxy do: the
 * parent folder is created, and an existing file is never overwritten.
 * Returns an error message instead when the file already exists.
 */
export async function reserveOut(out: string | undefined): Promise<ReservedOut | string | undefined> {
  if (!out) return undefined;
  const destination = resolve(out);
  await mkdir(dirname(destination), { recursive: true });
  let file;
  try {
    file = await open(destination, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const name = relative(process.cwd(), destination) || destination;
    return `${name} already exists, and TraceDojo never overwrites a saved report. Pass a new --out path, or delete the old file and run again.`;
  }
  let done = false;
  return {
    async save(report) {
      // The ID tells two runs with the same results apart once they are uploaded.
      const run = { id: randomUUID(), createdAt: new Date().toISOString() };
      await file.writeFile(`${JSON.stringify({ ...report, run }, null, 2)}\n`);
      await file.close();
      done = true;
    },
    async release() {
      if (done) return;
      done = true;
      await file.close();
      await unlink(destination).catch(() => undefined);
    },
  };
}
