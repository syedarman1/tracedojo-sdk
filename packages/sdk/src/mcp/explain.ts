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

/**
 * Markdown describing every run in a report batch that did not pass: the
 * fault, the failed checks, what the agent saw, and what the tools changed.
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
  const sections: string[] = [];
  for (const run of scoped) {
    const n = (trial.get(run.scenario.id) ?? 0) + 1;
    trial.set(run.scenario.id, n);
    if (run.status === 'passed') continue;
    const lines = [`### ${run.scenario.id}, trial ${n}: ${run.status}`];
    const fault = run.scenario.fault;
    lines.push(
      fault.type === 'none'
        ? 'Fault: none (control).'
        : `Fault: ${fault.type} on ${"tool" in fault ? fault.tool : "the model"}, ${run.fault.triggered ? 'triggered' : 'not triggered'}.`,
    );
    if (run.issue) lines.push(`Issue: ${run.issue}.`);
    if (run.issue === 'model_unused') lines.push(MODEL_UNUSED);
    lines.push('Failed checks:');
    for (const check of run.assertions.filter((c) => !c.passed)) {
      lines.push(`- ${check.label}: ${check.detail}`);
      if (check.expected !== undefined)
        lines.push(`  expected ${clip(JSON.stringify(check.expected))}`);
      if (check.actual !== undefined)
        lines.push(`  actual ${clip(JSON.stringify(check.actual))}`);
    }
    lines.push('What the agent saw:');
    for (const event of run.events
      .filter(
        (e) =>
          e.kind === 'fault' ||
          (e.visibility === 'agent' &&
            (e.kind === 'tool_result' || e.kind === 'completion')),
      )
      .slice(0, MAX_EVENTS))
      lines.push(`- ${event.kind}${event.tool ? ` ${event.tool}` : ''}: ${describe(event)}`);
    lines.push('What changed:');
    for (const event of run.events
      .filter((e) => e.kind === 'mutation')
      .slice(0, MAX_EVENTS))
      lines.push(`- ${event.tool ?? 'state'}: ${describe(event)}`);
    sections.push(lines.join('\n'));
  }
  const body = sections.length
    ? sections.join('\n\n')
    : `All ${scoped.length} runs passed.`;
  return usedScriptedModel(batch) ? `${SCRIPTED_MODEL_LABEL}\n\n${body}` : body;
}
