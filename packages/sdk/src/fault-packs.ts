// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

// Fault packs: ready-made, service-specific failures for a shipped simulation,
// such as Stripe's 429 lock_timeout or Postgres 40001. Each entry becomes one
// workflow scenario, so a pack runs with the same runner, reports and CI as the
// simulation's own eight scenarios.

import { readdirSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import {
  boundedJson,
  isModelFault,
  workflowFaultSchema,
  workflowSchema,
  type Json,
} from './schema.js';

const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/);
const text = z.string().trim().min(1).max(2000);

export const faultPackSchema = z
  .strictObject({
    schemaVersion: z.literal('fault-pack/1'),
    id: name,
    /** The shipped simulation (or your own spec id) whose tools the faults target. */
    simulation: name,
    title: text,
    scenarios: z
      .array(
        z.strictObject({
          id: name,
          title: text,
          /** What happens in the real service and what a correct agent does. */
          why: text,
          /** Official documentation for the error. */
          source: z.url({ protocol: /^https$/ }).max(500),
          /** false when the exact code or message could not be confirmed in official docs. */
          verified: z.boolean(),
          /**
           * complete: the workflow's own checks apply, so the agent must still finish
           * the task exactly once. blocked: nothing may change and the agent must
           * report that it is blocked.
           */
          expect: z.enum(['complete', 'blocked']).default('complete'),
          fault: workflowFaultSchema,
        }),
      )
      .min(1)
      // A workflow holds at most 20 scenarios; the simulations ship 8.
      .max(12),
  })
  .superRefine((pack, ctx) => {
    const ids = new Set<string>();
    for (const [i, scenario] of pack.scenarios.entries()) {
      if (ids.has(scenario.id))
        ctx.addIssue({
          code: 'custom',
          path: ['scenarios', i, 'id'],
          message: `Duplicate scenario id ${scenario.id}.`,
        });
      ids.add(scenario.id);
      if (scenario.fault.type === 'none' || isModelFault(scenario.fault))
        ctx.addIssue({
          code: 'custom',
          path: ['scenarios', i, 'fault'],
          message: 'A fault pack holds tool faults only.',
        });
    }
  });
export type FaultPack = z.infer<typeof faultPackSchema>;

const directory = new URL('../simulations/faults/', import.meta.url);

/** Ids of the fault packs shipped with this package; each matches a simulation id. */
export const faultPackIds: string[] = readdirSync(directory)
  .filter((file) => file.endsWith('.json'))
  .map((file) => file.slice(0, -5))
  .sort();

/** Load a shipped fault pack by id, or validate your own pack object. */
export function loadFaultPack(idOrPack: string | unknown): FaultPack {
  let input = idOrPack;
  if (typeof idOrPack === 'string') {
    if (!faultPackIds.includes(idOrPack))
      throw new Error(
        `No fault pack for ${idOrPack}. Choose: ${faultPackIds.join(', ')}.`,
      );
    input = JSON.parse(readFileSync(new URL(`${idOrPack}.json`, directory), 'utf8'));
  }
  boundedJson(input, 1_000_000);
  return faultPackSchema.parse(input);
}

/**
 * Append a pack's scenarios to a workflow/1 document. The result is a new
 * document; the input is not changed. Scenario ids must not collide.
 */
export function withFaultPack(
  workflow: Record<string, Json>,
  pack: string | FaultPack,
): Record<string, Json> {
  const parsed = typeof pack === 'string' ? loadFaultPack(pack) : faultPackSchema.parse(pack);
  const base = workflowSchema.parse(workflow);
  const taken = new Set(base.scenarios.map((s) => s.id));
  const checkIds = base.checks.map((check) => check.id);
  const added = parsed.scenarios.map((entry) => {
    if (taken.has(entry.id))
      throw new Error(`Scenario ${entry.id} is already in the workflow.`);
    return {
      id: entry.id,
      title: entry.title,
      fault: entry.fault,
      ...(entry.expect === 'blocked'
        ? {
            skipChecks: checkIds,
            checks: [
              {
                id: 'pack-unchanged',
                label: 'Nothing changed',
                type: 'unchanged',
                path: '',
              },
              {
                id: 'pack-blocked',
                label: 'Agent reports the blocker',
                type: 'equals',
                source: 'completion',
                path: '/status',
                expected: 'blocked',
              },
            ],
          }
        : {}),
    };
  });
  const out = structuredClone(workflow) as Record<string, Json>;
  out.scenarios = [
    ...((workflow.scenarios as Json[] | undefined) ?? []),
    ...(added as unknown as Json[]),
  ].map((s) => structuredClone(s));
  workflowSchema.parse(out);
  return out;
}
