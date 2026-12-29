// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { execFile } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { parseWorkflowReports } from '../reports.js';
import { commitShaSchema } from '../schema.js';
import { workflowTrends, type TrendPoint } from '../trends.js';

const MAX_FILES = 2000;
const MAX_REPORTS = 10000;
const MAX_FILE_BYTES = 50_000_000;
const MAX_ANCESTRY = 5000;
const MAX_SUSPECTS = 20;
const MAX_TIMELINE = 30;

/** Runs git in the repository; undefined when git is missing or fails. */
export function git(
  cwd: string,
  args: string[],
  signal?: AbortSignal,
): Promise<string | undefined> {
  return new Promise((done) => {
    execFile(
      'git',
      args,
      { cwd, timeout: 15000, maxBuffer: 10_000_000, signal, windowsHide: true },
      (error, stdout) => done(error ? undefined : stdout),
    );
  });
}

/**
 * The commit to label a fresh run with: HEAD, but only when the working tree
 * matches it. A run of uncommitted code says nothing about any commit.
 */
export async function cleanHead(
  cwd: string,
  outDir: string,
  signal?: AbortSignal,
): Promise<{ sha?: string; reason?: string }> {
  const sha = (await git(cwd, ['rev-parse', 'HEAD'], signal))?.trim();
  if (!sha || !commitShaSchema.safeParse(sha).success)
    return { reason: 'not a Git repository with commits' };
  const status = await git(
    cwd,
    [
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--',
      ':/',
      `:(exclude)${outDir}`,
      ':(exclude).tracedojo',
    ],
    signal,
  );
  if (status === undefined) return { reason: 'git status failed' };
  if (status.trim()) return { reason: 'uncommitted changes' };
  return { sha };
}

async function listFiles(root: string, depth: number, out: string[]) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') {
      out.push(root);
      return;
    }
    throw error;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (out.length >= MAX_FILES) return;
    const path = join(root, entry.name);
    if (entry.isDirectory() && depth > 0) await listFiles(path, depth - 1, out);
    else if (entry.isFile() && /\.jsonl?$/.test(entry.name)) out.push(path);
  }
}

/**
 * Reads workflow reports from report files, batches, upload bundles, and
 * exported hosted-project archives (.jsonl). Files that hold no workflow
 * reports are counted and skipped, never fatal.
 */
export async function loadHistory(roots: string[]) {
  const files: string[] = [];
  for (const root of roots) await listFiles(root, 4, files);
  const unique = [...new Set(files)];
  const reports: unknown[] = [];
  let skipped = 0;
  const add = (value: unknown) => {
    try {
      reports.push(...parseWorkflowReports(value));
    } catch {
      skipped++;
    }
  };
  for (const file of unique) {
    if (reports.length >= MAX_REPORTS) break;
    try {
      if ((await stat(file)).size > MAX_FILE_BYTES) {
        skipped++;
        continue;
      }
      const text = await readFile(file, 'utf8');
      if (file.endsWith('.jsonl')) {
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          const record = JSON.parse(line) as { type?: unknown; report?: unknown };
          if (record?.type === 'report') add(record.report);
        }
      } else add(JSON.parse(text));
    } catch {
      skipped++;
    }
  }
  return { files: unique.length, reports: reports.slice(0, MAX_REPORTS), skipped };
}

type Outcome = 'passed' | 'failed' | 'inconclusive';
const outcome = (point: TrendPoint): Outcome =>
  point.passRate === null
    ? 'inconclusive'
    : point.passRate === 100
      ? 'passed'
      : 'failed';

interface Commit {
  sha: string;
  date: string;
  author: string;
  subject: string;
}

async function describe(
  cwd: string,
  range: string[],
  signal?: AbortSignal,
): Promise<Commit[] | undefined> {
  const text = await git(
    cwd,
    [
      'log',
      `--max-count=${MAX_SUSPECTS + 1}`,
      '--format=%H%x1f%cs%x1f%an%x1f%s',
      ...range,
      '--',
    ],
    signal,
  );
  if (text === undefined) return undefined;
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha = '', date = '', author = '', subject = ''] = line.split('\x1f');
      return { sha, date, author, subject };
    });
}

const short = (sha: string) => sha.slice(0, 7);
const line = (point: TrendPoint, commit?: Commit) => {
  const trials = point.passed + point.failed + point.incomplete;
  const result =
    point.passRate === null
      ? `inconclusive (${point.reason ?? 'trials missing'})`
      : `${outcome(point)}, ${point.passed} of ${trials} trials passed (${Math.round(point.passRate)}%)`;
  const about = commit ? ` "${commit.subject}" (${commit.author}, ${commit.date})` : '';
  return `- ${short(point.commitSha)}${about}: ${result}`;
};

/** Merges points for the same commit from several suite versions. */
function merge(points: TrendPoint[]): TrendPoint[] {
  const byCommit = new Map<string, TrendPoint>();
  for (const point of points) {
    const seen = byCommit.get(point.commitSha);
    if (!seen) {
      byCommit.set(point.commitSha, { ...point, reportIds: [...point.reportIds] });
      continue;
    }
    seen.executions += point.executions;
    seen.planned += point.planned;
    seen.passed += point.passed;
    seen.failed += point.failed;
    seen.incomplete += point.incomplete;
    seen.reportIds.push(...point.reportIds);
    seen.recordedAt = seen.recordedAt > point.recordedAt ? seen.recordedAt : point.recordedAt;
    if (seen.passRate === null || point.passRate === null) {
      seen.passRate = null;
      seen.reason ??= point.reason;
    } else seen.passRate = (seen.passed / seen.planned) * 100;
  }
  return [...byCommit.values()];
}

/**
 * Pass rate by commit for each scenario, ordered by Git ancestry, and the
 * commit range where the newest failure began.
 */
export async function scenarioHistory(
  cwd: string,
  reports: unknown[],
  scenario?: string,
  signal?: AbortSignal,
): Promise<string> {
  const { series, unlabelled } = workflowTrends(reports);
  const groups = new Map<
    string,
    { scenarioId: string; title: string; agentId: string; workflow: string; suites: Set<string>; points: TrendPoint[] }
  >();
  for (const item of series) {
    const scenarioId = item.id.slice(item.id.lastIndexOf(':') + 1);
    if (scenario !== undefined && scenarioId !== scenario) continue;
    const key = JSON.stringify([item.workflow, item.agentId, scenarioId]);
    const group = groups.get(key) ?? {
      scenarioId,
      title: item.title,
      agentId: item.agentId,
      workflow: item.workflow,
      suites: new Set<string>(),
      points: [],
    };
    group.suites.add(item.suiteFingerprint);
    group.points.push(...item.points);
    groups.set(key, group);
  }
  const unlabelledNote = unlabelled
    ? `${unlabelled} loaded reports have no commit label and are not in this history.`
    : '';
  if (!groups.size)
    return [
      scenario === undefined
        ? 'No commit-labelled reports found.'
        : `No commit-labelled reports found for scenario ${scenario}.`,
      unlabelledNote,
      'run_tests labels its reports with HEAD when the working tree is clean. CI reports from `tracedojo test --commit <sha>` and exported project archives (.jsonl) can be passed as paths.',
    ]
      .filter(Boolean)
      .join('\n');

  const ancestry = (await git(
    cwd,
    ['rev-list', '--topo-order', `--max-count=${MAX_ANCESTRY}`, 'HEAD'],
    signal,
  ))
    ?.split('\n')
    .filter(Boolean);
  const position = new Map(ancestry?.map((sha, i) => [sha, i]) ?? []);

  const sections: string[] = [];
  for (const group of [...groups.values()].sort((a, b) =>
    a.scenarioId.localeCompare(b.scenarioId),
  )) {
    const points = merge(group.points);
    const onBranch = ancestry
      ? points
          .filter((p) => position.has(p.commitSha))
          .sort((a, b) => position.get(b.commitSha)! - position.get(a.commitSha)!)
      : points.sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
    const elsewhere = ancestry ? points.filter((p) => !position.has(p.commitSha)) : [];
    const commits = new Map<string, Commit>();
    const shas = onBranch.slice(-MAX_TIMELINE).map((p) => p.commitSha);
    if (ancestry && shas.length) {
      const described = await git(
        cwd,
        ['show', '--no-patch', '--format=%H%x1f%cs%x1f%an%x1f%s', ...shas, '--'],
        signal,
      );
      for (const row of described?.split('\n').filter(Boolean) ?? []) {
        const [sha = '', date = '', author = '', subject = ''] = row.split('\x1f');
        commits.set(sha, { sha, date, author, subject });
      }
    }

    const out = [
      `## ${group.scenarioId}: ${group.title}`,
      `Workflow "${group.workflow}", agent ${group.agentId}.`,
    ];
    if (group.suites.size > 1)
      out.push(
        `Reports come from ${group.suites.size} suite versions (a different scenario selection or an edited config), so check whether the scenario itself changed.`,
      );

    const conclusive = onBranch.filter((p) => outcome(p) !== 'inconclusive');
    const newest = conclusive.at(-1);
    if (!ancestry)
      out.push(
        'Verdict: Git history is unavailable here, so commits are ordered by report time and no culprit range is given.',
      );
    else if (!newest)
      out.push('Verdict: no report with a commit label on this branch has a clear pass or fail.');
    else if (outcome(newest) === 'passed')
      out.push(
        `Verdict: passing at the newest recorded commit on this branch, ${short(newest.commitSha)}.`,
      );
    else {
      let lastPassIndex = conclusive.length - 1;
      while (lastPassIndex >= 0 && outcome(conclusive[lastPassIndex]!) !== 'passed')
        lastPassIndex--;
      if (lastPassIndex === -1)
        out.push(
          `Verdict: failing in every recorded commit on this branch, back to ${short(conclusive[0]!.commitSha)}. No passing commit is recorded to compare with; call run_tests on an older commit to find one.`,
        );
      else {
        const good = conclusive[lastPassIndex]!;
        const bad = conclusive[lastPassIndex + 1]!;
        const suspects = await describe(
          cwd,
          [`^${good.commitSha}`, bad.commitSha],
          signal,
        );
        if (suspects?.length === 1)
          out.push(
            `Verdict: broke at ${short(bad.commitSha)} "${suspects[0]!.subject}" (${suspects[0]!.author}, ${suspects[0]!.date}). It passed at its parent ${short(good.commitSha)}.`,
            `Inspect it with: git show ${bad.commitSha}`,
          );
        else if (suspects?.length) {
          const more = suspects.length > MAX_SUSPECTS;
          out.push(
            `Verdict: broke between ${short(good.commitSha)} (last passing record) and ${short(bad.commitSha)} (first failing record). ${more ? `More than ${MAX_SUSPECTS}` : suspects.length} commits could be the cause, newest first:`,
            ...suspects
              .slice(0, MAX_SUSPECTS)
              .map((c) => `  - ${short(c.sha)} "${c.subject}" (${c.author}, ${c.date})`),
            'Narrow it down by checking out a commit in the range and calling run_tests with this scenario and the same trials.',
          );
        } else
          out.push(
            `Verdict: broke between ${short(good.commitSha)} (last passing record) and ${short(bad.commitSha)} (first failing record).`,
          );
      }
    }

    if (onBranch.length) {
      out.push(
        `History on this branch, oldest first${onBranch.length > MAX_TIMELINE ? ` (last ${MAX_TIMELINE} of ${onBranch.length})` : ''}:`,
        ...onBranch.slice(-MAX_TIMELINE).map((p) => line(p, commits.get(p.commitSha))),
      );
    }
    if (elsewhere.length)
      out.push(
        `Not in this branch's history (another branch, a rewritten commit, or beyond a shallow clone): ${elsewhere
          .map((p) => `${short(p.commitSha)} ${outcome(p)}`)
          .join(', ')}.`,
      );
    sections.push(out.join('\n'));
  }
  return [
    ...sections,
    'A failed point means at least one trial failed under the fault. A point is inconclusive (no clear pass or fail) when the run with no fault failed or trials are missing.',
    unlabelledNote,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** The directories and files scenario_history reads, relative to cwd. */
export function historyRoots(cwd: string, outDir: string, extra: string[]) {
  return [...new Set([outDir, '.tracedojo', ...extra])].map((p) => join(cwd, p));
}
