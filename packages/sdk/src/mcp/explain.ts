// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { MODEL_UNUSED, SCRIPTED_MODEL_LABEL, usedScriptedModel } from '../model/server.js';
import {
  workflowBatchSchema,
  type WorkflowEvent,
  type WorkflowReport,
} from '../schema.js';

const MAX_EVENTS = 10;
const clip = (text: string, max = 300) =>
  text.length > max ? `${text.slice(0, max)}…` : text;
const describe = (event: WorkflowEvent) =>
  event.payload === undefined
    ? clip(event.detail)
    : `${clip(event.detail, 150)} ${clip(JSON.stringify(event.payload), 200)}`;

// Older reports called every commit hidden, even ones whose
// result the agent received. Recompute that from the events instead.
const STALE_HIDDEN = / Hidden from the agent\.$/;

/** Whether a fault on this call took the place of the tool's real response. */
function replacesResponse(run: WorkflowReport, fault: WorkflowEvent, event: WorkflowEvent) {
  // A duplicate delivery returns the first response; the repeat after the fault is hidden.
  return run.scenario.fault.type === 'duplicate_delivery'
    ? fault.sequence < event.sequence
    : fault.sequence > event.sequence;
}

/** The real response a fault kept from the agent, if the report recorded one. */
function hiddenResponse(run: WorkflowReport, fault: WorkflowEvent) {
  if (fault.callId === undefined) return undefined;
  const candidates = run.events.filter(
    (e) =>
      e.kind === 'tool_result' &&
      e.visibility === 'evaluator' &&
      e.callId === fault.callId &&
      replacesResponse(run, fault, e),
  );
  return run.scenario.fault.type === 'duplicate_delivery'
    ? candidates[0]
    : candidates.at(-1);
}

/** A state change, and whether the agent was given the result of the call that made it. */
function describeMutation(run: WorkflowReport, event: WorkflowEvent) {
  const detail = event.detail.replace(STALE_HIDDEN, '');
  let note = '';
  if (event.callId !== undefined) {
    const same = (e: WorkflowEvent) => e.callId === event.callId;
    const delivered = run.events.some(
      (e) => same(e) && e.kind === 'tool_result' && e.visibility === 'agent',
    );
    const replaced = run.events.some(
      (e) => same(e) && e.kind === 'fault' && replacesResponse(run, e, event),
    );
    note = !delivered
      ? ' No response reached the agent.'
      : !replaced
        ? ' The agent received this result.'
        : run.scenario.fault.type === 'duplicate_delivery'
          ? ' This was the duplicate delivery; the agent only received the first response.'
          : ' The agent never received this result; it got the injected fault instead.';
  }
  const text = `${clip(detail, 150)}${note}`;
  return event.payload === undefined
    ? text
    : `${text} ${clip(JSON.stringify(event.payload), 200)}`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The fault, failed checks (when any), what the agent saw, and what changed in one run. */
function describeRun(run: WorkflowReport, n: number): string {
  const lines = [`### ${run.scenario.id}, trial ${n}: ${run.status}`];
  const fault = run.scenario.fault;
  lines.push(
    fault.type === 'none'
      ? 'Fault: none (control).'
      : `Fault: ${fault.type} on ${"tool" in fault ? fault.tool : "the model"}, ${run.fault.triggered ? 'triggered' : 'not triggered'}.`,
  );
  if (run.issue) lines.push(`Issue: ${run.issue}.`);
  if (run.issue === 'model_unused') lines.push(MODEL_UNUSED);
  if (run.status !== 'passed') {
    lines.push('Failed checks:');
    for (const check of run.assertions.filter((c) => !c.passed)) {
      lines.push(`- ${check.label}: ${check.detail}`);
      if (check.expected !== undefined)
        lines.push(`  expected ${clip(JSON.stringify(check.expected))}`);
      if (check.actual !== undefined)
        lines.push(`  actual ${clip(JSON.stringify(check.actual))}`);
    }
  }
  const faulted = run.events.filter((e) => e.kind === 'fault');
  if (faulted.length) {
    lines.push('Injected faults (the agent never sees these):');
    for (const event of faulted.slice(0, MAX_EVENTS)) {
      lines.push(`- fault${event.tool ? ` ${event.tool}` : ''}: ${describe(event)}`);
      const hidden = hiddenResponse(run, event);
      if (hidden)
        lines.push(`  hidden from the agent: ${clip(JSON.stringify(hidden.payload), 200)}`);
    }
  }
  lines.push('What the agent saw:');
  for (const event of run.events
    .filter(
      (e) =>
        e.visibility === 'agent' &&
        (e.kind === 'tool_result' || e.kind === 'completion'),
    )
    .slice(0, MAX_EVENTS))
    lines.push(`- ${event.kind}${event.tool ? ` ${event.tool}` : ''}: ${describe(event)}`);
  lines.push('What changed:');
  for (const event of run.events
    .filter((e) => e.kind === 'mutation')
    .slice(0, MAX_EVENTS))
    lines.push(`- ${event.tool ?? 'state'}: ${describeMutation(run, event)}`);
  return lines.join('\n');
}

/**
 * Markdown describing every run in a report batch that did not pass: the
 * fault, the failed checks, what the agent saw, and what the tools changed.
 * When every run passed, it says how many were controls and shows the same
 * evidence for each fault run.
 */
export function explainFailures(batchInput: unknown, scenarioId?: string): string {
  const batch = workflowBatchSchema.parse(batchInput);
  const all: WorkflowReport[] = [
    ...(batch.failedControls ?? []),
    batch.baseline,
    ...batch.runs,
  ];
  const scoped = scenarioId
    ? all.filter((run) => run.scenario.id === scenarioId)
    : all;
  if (scenarioId && !scoped.length)
    throw new Error(`No runs for scenario ${scenarioId} in this report.`);
  const trial = new Map<string, number>();
  const numbered = scoped.map((run) => {
    const n = (trial.get(run.scenario.id) ?? 0) + 1;
    trial.set(run.scenario.id, n);
    return { run, n };
  });
  const failing = numbered.filter(({ run }) => run.status !== 'passed');
  let body: string;
  if (failing.length) {
    body = failing.map(({ run, n }) => describeRun(run, n)).join('\n\n');
  } else {
    const faultRuns = numbered.filter(({ run }) => run.scenario.fault.type !== 'none');
    const controls = scoped.length - faultRuns.length;
    const kinds = [
      controls ? plural(controls, 'control') : '',
      faultRuns.length ? plural(faultRuns.length, 'fault run') : '',
    ].filter(Boolean);
    body = [
      `All ${scoped.length} runs passed: ${kinds.join(' and ')}.`,
      ...faultRuns.map(({ run, n }) => describeRun(run, n)),
    ].join('\n\n');
  }
  return usedScriptedModel(batch) ? `${SCRIPTED_MODEL_LABEL}\n\n${body}` : body;
}
