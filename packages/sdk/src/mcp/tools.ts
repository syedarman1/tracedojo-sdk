// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  compareWorkflowBatches,
  comparisonExitCode,
  comparisonSummary,
} from '../compare.js';
import { parseWorkflow } from '../schema.js';
import { explainFailures } from './explain.js';
import { cleanHead, historyRoots, loadHistory, scenarioHistory } from './history.js';

export interface McpOptions {
  /** The agent repository; every path below is relative to it. */
  cwd: string;
  config: string;
  adapter: string;
  outDir: string;
  /** The TraceDojo CLI script that runs each test in a fresh process. */
  cliPath: string;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolResult {
  text: string;
  isError: boolean;
}

const reportArg = {
  type: 'string',
  description: 'Report JSON path relative to the repository, as run_tests returned it.',
};

export const toolDefs: ToolDef[] = [
  {
    name: 'list_scenarios',
    description:
      "List the agent task and the tool-failure scenarios configured in this repository's TraceDojo suite.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'run_tests',
    description:
      'Run the agent once with no fault (the control), then through the chosen failure scenarios, in a new process. Saves a new report and returns its path and a summary. Use the same scenarios and trials before and after a fix.',
    inputSchema: {
      type: 'object',
      properties: {
        scenarios: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Scenario IDs to run. Default: all.',
        },
        trials: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          description: 'Independent attempts per scenario. Default 1.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'explain_failure',
    description:
      'Explain the runs in a report that did not pass: the fault TraceDojo caused, the failed checks, what the agent saw, and what its tools actually changed. If every run passed, it counts the control runs (no fault) and shows the same details for each fault run.',
    inputSchema: {
      type: 'object',
      properties: {
        report: reportArg,
        scenario: { type: 'string', description: 'Optional scenario ID.' },
      },
      required: ['report'],
      additionalProperties: false,
    },
  },
  {
    name: 'compare',
    description:
      'Compare a report from before a change (base) with one from after it (candidate). Says whether the change is better or the same, worse, or not comparable.',
    inputSchema: {
      type: 'object',
      properties: { base: reportArg, candidate: reportArg },
      required: ['base', 'candidate'],
      additionalProperties: false,
    },
  },
  {
    name: 'scenario_history',
    description:
      "Show each scenario's pass rate by commit, ordered by this branch's Git history, and the commit or commit range where a passing scenario started failing. Reads saved reports labelled with a commit: run_tests reports, reports under .tracedojo/, and any report files, directories, or exported project archives (.jsonl) named in paths.",
    inputSchema: {
      type: 'object',
      properties: {
        scenario: { type: 'string', description: 'Optional scenario ID.' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 20,
          description:
            'Extra report files or directories relative to the repository, such as downloaded CI reports or a project export.',
        },
      },
      additionalProperties: false,
    },
  },
];

/** Resolves a tool path, refusing anything outside the repository. */
export function insideCwd(cwd: string, path: string): string {
  const full = resolve(cwd, path);
  const rel = relative(cwd, full);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    throw new Error(`Paths must stay inside ${cwd}.`);
  return full;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function stringArg(args: Record<string, unknown>, key: string, required: boolean) {
  const value = args[key];
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || !value)
    throw new Error(`${key} must be a non-empty string.`);
  return value;
}

async function readJson(path: string): Promise<unknown> {
  const text = await readFile(path, 'utf8');
  if (text.length > 50_000_000) throw new Error('The report is too large.');
  return JSON.parse(text);
}

async function readOptional(path: string): Promise<unknown> {
  try {
    return await readJson(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function listScenarios(options: McpOptions): Promise<string> {
  const workflow = parseWorkflow(
    await readJson(insideCwd(options.cwd, options.config)),
  );
  return [
    `Task: ${workflow.task}`,
    'Scenarios:',
    ...workflow.scenarios.map(
      (s) =>
        `- ${s.id} (${s.fault.type} on ${'tool' in s.fault ? s.fault.tool : 'the model'}): ${s.title}`,
    ),
  ].join('\n');
}

async function runTests(
  args: Record<string, unknown>,
  options: McpOptions,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const trials = args.trials ?? 1;
  if (!Number.isInteger(trials) || (trials as number) < 1 || (trials as number) > 20)
    throw new Error('trials must be an integer from 1 to 20.');
  const scenarios = args.scenarios;
  if (
    scenarios !== undefined &&
    (!Array.isArray(scenarios) ||
      !scenarios.length ||
      !scenarios.every((s) => typeof s === 'string' && /^[^,\s]+$/.test(s)))
  )
    throw new Error('scenarios must be a non-empty list of scenario IDs.');
  insideCwd(options.cwd, options.config);
  insideCwd(options.cwd, options.adapter);
  const stem = join(
    options.outDir,
    `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`,
  );
  const out = `${stem}.json`;
  const summary = `${stem}.md`;
  insideCwd(options.cwd, out);
  const head = await cleanHead(options.cwd, options.outDir, signal);
  const cliArgs = [
    options.cliPath,
    'test',
    '--config',
    options.config,
    '--adapter',
    options.adapter,
    '--trials',
    String(trials),
    '--out',
    out,
    '--summary',
    summary,
    ...(scenarios ? ['--scenarios', (scenarios as string[]).join(',')] : []),
    ...(head.sha ? ['--commit', head.sha] : []),
  ];
  const { code, stderr } = await new Promise<{ code: number | null; stderr: string }>(
    (done, fail) => {
      const child = spawn(process.execPath, cliArgs, {
        cwd: options.cwd,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let err = '';
      let force: NodeJS.Timeout | undefined;
      // SIGTERM lets the run save a cancelled report; a run stuck in
      // customer code gets SIGKILL after five seconds.
      const stop = () => {
        child.kill('SIGTERM');
        force = setTimeout(() => child.kill('SIGKILL'), 5000);
      };
      if (signal?.aborted) stop();
      else signal?.addEventListener('abort', stop, { once: true });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        err = (err + chunk).slice(-2000);
      });
      child.once('error', fail);
      child.once('close', (exit) => {
        clearTimeout(force);
        signal?.removeEventListener('abort', stop);
        done({ code: exit, stderr: err });
      });
    },
  );
  if (signal?.aborted) return { isError: true, text: 'The test run was cancelled.' };
  // 0 passed, 1 failed, 3 incomplete (failed control or inconclusive
  // trials): all three saved a report the agent can explain or compare.
  if (code !== 0 && code !== 1 && code !== 3)
    return {
      isError: true,
      text: stderr.trim() || `The test run stopped (exit ${code ?? 'signal'}).`,
    };
  const text = await readFile(insideCwd(options.cwd, summary), 'utf8');
  return {
    isError: false,
    text: `Result: ${code === 0 ? 'passed' : code === 1 ? 'failed' : 'incomplete'}\nReport: ${out}\nCommit: ${head.sha ?? `none (${head.reason}), so scenario_history will not include this run`}\n\n${text}`,
  };
}

async function compare(args: Record<string, unknown>, options: McpOptions) {
  const base = insideCwd(options.cwd, stringArg(args, 'base', true)!);
  const candidate = insideCwd(options.cwd, stringArg(args, 'candidate', true)!);
  const result = compareWorkflowBatches(
    await readOptional(base),
    await readOptional(candidate),
  );
  const code = comparisonExitCode(result);
  const label = code === 0 ? 'better or same' : code === 1 ? 'worse' : 'incomplete';
  return `Result: ${label} (exit ${code})\n\n${comparisonSummary(result)}`;
}

async function history(
  args: Record<string, unknown>,
  options: McpOptions,
  signal?: AbortSignal,
) {
  const paths = args.paths ?? [];
  if (
    !Array.isArray(paths) ||
    paths.length > 20 ||
    !paths.every((p) => typeof p === 'string' && p)
  )
    throw new Error('paths must be a list of up to 20 file or directory paths.');
  for (const path of [options.outDir, ...(paths as string[])])
    insideCwd(options.cwd, path);
  const loaded = await loadHistory(
    historyRoots(options.cwd, options.outDir, paths as string[]),
  );
  const text = await scenarioHistory(
    options.cwd,
    loaded.reports,
    stringArg(args, 'scenario', false),
    signal,
  );
  const skipped = loaded.skipped
    ? ` ${loaded.skipped} files held no readable workflow reports and were skipped.`
    : '';
  return `Read ${loaded.reports.length} reports from ${loaded.files} files.${skipped}\n\n${text}`;
}

/** Runs one MCP tool call. Failures come back as tool errors, never throws. */
export async function callTool(
  name: string,
  rawArgs: unknown,
  options: McpOptions,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const args = record(rawArgs);
  try {
    switch (name) {
      case 'list_scenarios':
        return { isError: false, text: await listScenarios(options) };
      case 'run_tests':
        return await runTests(args, options, signal);
      case 'explain_failure': {
        const report = insideCwd(options.cwd, stringArg(args, 'report', true)!);
        return {
          isError: false,
          text: explainFailures(
            await readJson(report),
            stringArg(args, 'scenario', false),
          ),
        };
      }
      case 'compare':
        return { isError: false, text: await compare(args, options) };
      case 'scenario_history':
        return { isError: false, text: await history(args, options, signal) };
      default:
        return { isError: true, text: `Unknown tool: ${name}.` };
    }
  } catch (error) {
    // Schema errors can echo customer data; only plain Errors are ours.
    const text =
      (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? 'File not found. Check the path.'
        : error instanceof Error && error.constructor === Error
          ? error.message
          : 'Invalid input. Check the file paths, JSON, and workflow contract.';
    return { isError: true, text };
  }
}
