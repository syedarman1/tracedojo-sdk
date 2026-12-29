// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import {
  boundedJson,
  stableJson,
  workflowBatchSchema,
  type WorkflowReport,
} from './schema.js';

export interface ScenarioComparison {
  id: string;
  title: string;
  trials: number;
  baseFailures: number;
  candidateFailures: number;
  regressedChecks: string[];
  status: 'regressed' | 'improved' | 'unchanged';
}
export interface WorkflowComparison {
  schemaVersion: 'workflow-comparison/1';
  status: 'no_regressions' | 'regressed' | 'incomparable';
  reason: string;
  scenarios: ScenarioComparison[];
}

export function incompleteComparison(reason: string): WorkflowComparison {
  return {
    schemaVersion: 'workflow-comparison/1',
    status: 'incomparable',
    reason,
    scenarios: [],
  };
}

function group(runs: WorkflowReport[]) {
  const groups = new Map<string, WorkflowReport[]>();
  for (const run of runs)
    groups.set(run.scenario.id, [...(groups.get(run.scenario.id) ?? []), run]);
  return groups;
}

function conditions(run: WorkflowReport) {
  return stableJson({
    workflow: run.workflow,
    initialState: run.initialState,
    scenario: run.scenario,
    definitions: run.definitions,
    clock: run.clock
      ? {
          mode: run.clock.mode,
          startMs: run.clock.startMs,
          maxTimeMs: run.clock.maxTimeMs,
        }
      : null,
  });
}

function failureCounts(runs: WorkflowReport[]) {
  const counts = new Map<string, number>();
  for (const run of runs) {
    for (const check of run.assertions)
      if (!check.passed) counts.set(check.id, (counts.get(check.id) ?? 0) + 1);
    if (run.issue)
      counts.set(
        `execution:${run.issue}`,
        (counts.get(`execution:${run.issue}`) ?? 0) + 1,
      );
  }
  return counts;
}

/** Compare matched observations, never treat missing or changed evidence as a pass. */
const MODEL_NOTE =
  'The two reports used different models, so a difference may come from the model, not the agent.';
const modelKey = (input: unknown) => {
  const parsed = workflowBatchSchema.safeParse(input);
  return parsed.success ? (parsed.data.baseline.execution?.model?.scriptSha256 ?? 'live') : undefined;
};

export function compareWorkflowBatches(
  baseInput: unknown,
  candidateInput: unknown,
): WorkflowComparison {
  const result = compareBatches(baseInput, candidateInput);
  if (result.status === 'incomparable') return result;
  // The note never changes the verdict: a model swap is worth knowing, not a regression.
  return modelKey(baseInput) !== modelKey(candidateInput)
    ? { ...result, reason: `${result.reason} ${MODEL_NOTE}` }
    : result;
}

function compareBatches(
  baseInput: unknown,
  candidateInput: unknown,
): WorkflowComparison {
  if (baseInput === undefined || candidateInput === undefined)
    return incompleteComparison(
      'One of the two reports is missing. Run the tests on both versions, then compare.',
    );
  boundedJson(baseInput);
  boundedJson(candidateInput);
  const base = workflowBatchSchema.parse(baseInput);
  const candidate = workflowBatchSchema.parse(candidateInput);
  if (
    base.baseline.suiteFingerprint !== candidate.baseline.suiteFingerprint ||
    base.baseline.agent.id !== candidate.baseline.agent.id ||
    conditions(base.baseline) !== conditions(candidate.baseline)
  )
    return incompleteComparison(
      'The test setup or the agent ID changed, so these reports cannot be compared. Run the same tests on both versions.',
    );
  if (base.baseline.status !== 'passed')
    return incompleteComparison(
      'In the base report, the agent failed even with no fault. Fix that first, then compare.',
    );
  if (candidate.baseline.status === 'failed')
    return {
      schemaVersion: 'workflow-comparison/1',
      status: 'regressed',
      reason:
        'In the new report, the agent fails even with no fault, so its fault trials were skipped.',
      scenarios: [
        {
          id: 'baseline',
          title: 'No-fault control',
          trials: 1,
          baseFailures: 0,
          candidateFailures: 1,
          regressedChecks: [...failureCounts([candidate.baseline]).keys()],
          status: 'regressed',
        },
      ],
    };
  const complete = (batch: typeof base) =>
    !batch.skippedReason &&
    batch.runs.length === batch.planned &&
    batch.baseline.status === 'passed' &&
    batch.runs.every(
      (run) => ['passed', 'failed'].includes(run.status) && run.fault.triggered,
    );
  if (!complete(base) || !complete(candidate))
    return incompleteComparison(
      'Some trials are missing, were interrupted, or never reached their fault, so recovery was not tested.',
    );
  const left = group(base.runs);
  const right = group(candidate.runs);
  if (
    base.planned !== candidate.planned ||
    left.size !== right.size ||
    [...left].some(([id, runs]) => right.get(id)?.length !== runs.length)
  )
    return incompleteComparison(
      'The reports have different scenarios or trial counts. Run the same scenarios with the same number of trials.',
    );
  const scenarios: ScenarioComparison[] = [];
  for (const [id, before] of left) {
    const after = right.get(id)!;
    if (
      [...before, ...after].some(
        (run) => conditions(run) !== conditions(before[0]!),
      )
    )
      return incompleteComparison(
        'The scenarios recorded in these reports do not match. Check that neither file was edited.',
      );
    const a = failureCounts(before);
    const b = failureCounts(after);
    const regressedChecks = [...b]
      .filter(([key, count]) => count > (a.get(key) ?? 0))
      .map(([key]) => key);
    const baseFailures = before.filter((run) => run.status === 'failed').length;
    const candidateFailures = after.filter(
      (run) => run.status === 'failed',
    ).length;
    const regressed =
      candidateFailures > baseFailures || regressedChecks.length > 0;
    const improved =
      candidateFailures < baseFailures ||
      [...a].some(([key, count]) => count > (b.get(key) ?? 0));
    scenarios.push({
      id,
      title: before[0]!.scenario.title,
      trials: before.length,
      baseFailures,
      candidateFailures,
      regressedChecks,
      status: regressed ? 'regressed' : improved ? 'improved' : 'unchanged',
    });
  }
  const regressions = scenarios.filter((s) => s.status === 'regressed').length;
  return {
    schemaVersion: 'workflow-comparison/1',
    status: regressions ? 'regressed' : 'no_regressions',
    reason: regressions
      ? `${regressions} scenario(s) got worse than the base report.`
      : improvementReason(scenarios),
    scenarios,
  };
}

/** Names the scenarios with fewer failed trials, so a fix reads as one. */
function improvementReason(scenarios: ScenarioComparison[]): string {
  const fewer = scenarios.filter((s) => s.candidateFailures < s.baseFailures);
  if (!fewer.length)
    return 'No new failures. Existing failures may remain.';
  const list = (items: ScenarioComparison[]) =>
    items
      .map((s) => `${s.title} (${s.baseFailures} to ${s.candidateFailures} failed trials)`)
      .join(', ');
  const fixed = fewer.filter((s) => s.candidateFailures === 0);
  const better = fewer.filter((s) => s.candidateFailures > 0);
  return [
    'No new failures.',
    ...(fixed.length ? [`Fixed: ${list(fixed)}.`] : []),
    ...(better.length ? [`Improved: ${list(better)}.`] : []),
    ...(scenarios.some((s) => s.candidateFailures > 0)
      ? ['Existing failures may remain.']
      : []),
  ].join(' ');
}

export function comparisonExitCode(result: WorkflowComparison): 0 | 1 | 3 {
  return result.status === 'incomparable'
    ? 3
    : result.status === 'regressed'
      ? 1
      : 0;
}

const escape = (value: string) =>
  value.replace(/[&<>|`*_[\]\\\r\n@]/g, (char) =>
    char === '\r' || char === '\n' ? ' ' : `&#${char.charCodeAt(0)};`,
  );
export function comparisonSummary(result: WorkflowComparison): string {
  return [
    `## TraceDojo: ${result.status === 'regressed' ? 'Regressions found' : result.status === 'incomparable' ? 'Comparison incomplete' : 'No regressions'}`,
    '',
    escape(result.reason),
    '',
    '| Scenario | Failures before | Failures after | Trials | Change |',
    '| --- | ---: | ---: | ---: | --- |',
    ...result.scenarios.map(
      (s) =>
        `| ${escape(s.title)} | ${s.baseFailures} | ${s.candidateFailures} | ${s.trials} | ${s.status} |`,
    ),
    '',
    ...result.scenarios
      .filter((s) => s.regressedChecks.length)
      .map(
        (s) =>
          `- ${escape(s.title)}: increased failures for ${s.regressedChecks.map(escape).join(', ')}.`,
      ),
    '',
    'These counts cover only these trials. They do not prove the agent is reliable. TraceDojo does not check that both versions used the same tool code, so review that yourself.',
    '',
  ].join('\n');
}
