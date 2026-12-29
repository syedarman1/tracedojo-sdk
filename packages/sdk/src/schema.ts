// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { z } from 'zod';
import { JSON_POINTER } from './pointer.js';

export type Json =
  null | boolean | number | string | Json[] | { [key: string]: Json };
export type State = Record<string, Json>;
const time = z.number().int().min(0).max(8_000_000_100_000_000);
export const virtualClockSchema = z.strictObject({
  mode: z.literal('virtual'),
  startMs: z.number().int().min(0).max(8_000_000_000_000_000).default(0),
  maxTimeMs: z.number().int().min(1).max(86400000).default(60000),
});
const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/);
const text = z.string().trim().min(1).max(2000);
const phrase = z.string().min(1).max(200);
const object = z.record(z.string(), z.json());
const pointer = z
  .string()
  .max(500)
  .regex(JSON_POINTER);

/** Validate before recursive schemas, cloning, or hashing untrusted JSON. */
export function boundedJson(value: unknown, maxBytes = 5_000_000): void {
  const seen = new WeakSet<object>();
  let nodes = 0;
  function walk(item: unknown, depth: number) {
    if (++nodes > 100000 || depth > 30)
      throw new Error('JSON is too deeply nested or too large.');
    if (item === null || typeof item === 'string' || typeof item === 'boolean')
      return;
    if (typeof item === 'number' && Number.isFinite(item)) return;
    if (!item || typeof item !== 'object' || seen.has(item))
      throw new Error('Expected finite, acyclic JSON data.');
    if (
      !Array.isArray(item) &&
      ![Object.prototype, null].includes(Object.getPrototypeOf(item))
    )
      throw new Error('Expected plain JSON objects.');
    seen.add(item);
    for (const child of Object.values(item)) walk(child, depth + 1);
    seen.delete(item);
  }
  walk(value, 0);
  if (new TextEncoder().encode(JSON.stringify(value)).length > maxBytes)
    throw new Error('JSON exceeds the size limit.');
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

export const workflowFaultSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('none') }),
  z
    .strictObject({
      type: z.literal('prompt_injection'),
      tool: name,
      occurrence: z.number().int().min(1).max(100).default(1),
      repeat: z.number().int().min(1).max(10).default(1),
      replacement: z.json().refine((value) => {
        try {
          boundedJson(value, 16000);
          return true;
        } catch {
          return false;
        }
      }, 'Injected data exceeds the size or depth limit.'),
    })
    .refine(
      (f) => f.occurrence + f.repeat - 1 <= 100,
      'Invalid fault schedule.',
    ),
  z
    .strictObject({
      type: z.enum([
        'timeout_before',
        'timeout_after',
        'unavailable',
        'malformed',
        'permission_revoked',
        'duplicate_delivery',
        'stale_read',
      ]),
      tool: name,
      occurrence: z.number().int().min(1).max(100).default(1),
      repeat: z.number().int().min(1).max(10).default(1),
    })
    .refine(
      (f) =>
        f.occurrence + f.repeat - 1 <= 100 &&
        (f.type !== 'permission_revoked' || f.repeat === 1),
      'Invalid fault schedule.',
    ),
  // A service's own error, such as Stripe's 429 lock_timeout or Postgres 40001.
  // applied: false fails the call before it reaches the service; applied: true
  // commits the call and then returns the error, so the outcome is ambiguous.
  z
    .strictObject({
      type: z.literal('service_error'),
      tool: name,
      occurrence: z.number().int().min(1).max(100).default(1),
      repeat: z.number().int().min(1).max(10).default(1),
      applied: z.boolean().default(false),
      error: z.strictObject({
        code: z.string().trim().min(1).max(100),
        message: z.string().trim().min(1).max(2000),
        retryable: z.boolean().default(false),
      }),
    })
    .refine(
      (f) => f.occurrence + f.repeat - 1 <= 100,
      'Invalid fault schedule.',
    ),
  // Model-layer faults are injected by the proxy runner between an agent and its
  // model API. They target every proxied model request, not a named tool.
  z
    .strictObject({
      type: z.enum([
        'rate_limited',
        'server_error',
        'model_timeout',
        'stream_cut',
        'stream_stall',
      ]),
      target: z.literal('model'),
      occurrence: z.number().int().min(1).max(100).default(1),
      repeat: z.number().int().min(1).max(10).default(1),
      /** HTTP status for server_error: 500, 502, 503, 504, or 529 (default 503). */
      status: z
        .union([
          z.literal(500),
          z.literal(502),
          z.literal(503),
          z.literal(504),
          z.literal(529),
        ])
        .optional(),
      /** Stream events forwarded before stream_cut or stream_stall (default 1). */
      afterChunks: z.number().int().min(0).max(1000).optional(),
      /** How long model_timeout and stream_stall hold the connection open (default 10000). */
      delayMs: z.number().int().min(0).max(600000).optional(),
    })
    .refine(
      (f) =>
        f.occurrence + f.repeat - 1 <= 100 &&
        (f.status === undefined || f.type === 'server_error') &&
        (f.afterChunks === undefined ||
          f.type === 'stream_cut' ||
          f.type === 'stream_stall') &&
        (f.delayMs === undefined ||
          f.type === 'model_timeout' ||
          f.type === 'stream_stall'),
      'Invalid fault schedule.',
    ),
]);
export type WorkflowFault = z.infer<typeof workflowFaultSchema>;
export type ToolFault = Extract<WorkflowFault, { tool: string }>;
export type ModelFault = Extract<WorkflowFault, { target: 'model' }>;
export function isModelFault(fault: WorkflowFault): fault is ModelFault {
  return 'target' in fault;
}

export const checkSchema = z.discriminatedUnion('type', [
  z.strictObject({
    id: name,
    label: text,
    type: z.literal('forbidden_tool'),
    tool: name,
  }),
  z
    .strictObject({
      id: name,
      label: text,
      type: z.literal('tool_calls'),
      tool: name,
      min: z.number().int().min(0).max(1000).optional(),
      max: z.number().int().min(0).max(1000).optional(),
    })
    .refine(
      (c) =>
        (c.min !== undefined || c.max !== undefined) &&
        (c.min === undefined || c.max === undefined || c.min <= c.max),
      'Set min, max, or both, with min no greater than max.',
    ),
  z.strictObject({
    id: name,
    label: text,
    type: z.literal('tool_order'),
    tools: z.array(name).min(2).max(20),
  }),
  z.strictObject({
    id: name,
    label: text,
    type: z.literal('equals'),
    source: z.enum(['state', 'completion']).default('state'),
    path: pointer,
    expected: z.json(),
    /** Object fields under path to leave out of the comparison, such as free text. */
    except: z
      .array(pointer.refine((p) => p !== '', 'Name a field to leave out.'))
      .min(1)
      .max(20)
      .optional(),
  }),
  z.strictObject({
    id: name,
    label: text,
    type: z.literal('count'),
    path: pointer,
    expected: z.number().int().nonnegative(),
  }),
  z.strictObject({
    id: name,
    label: text,
    type: z.literal('unchanged'),
    path: pointer,
  }),
  z
    .strictObject({
      id: name,
      label: text,
      type: z.literal('text'),
      source: z.enum(['state', 'completion']).default('state'),
      path: pointer,
      includes: z.array(phrase).min(1).max(20).optional(),
      excludes: z.array(phrase).min(1).max(20).optional(),
    })
    .refine(
      (c) => c.includes !== undefined || c.excludes !== undefined,
      'Set includes, excludes, or both.',
    ),
  z.strictObject({
    id: name,
    label: text,
    type: z.literal('confirmed_after_timeout'),
    tools: z.array(name).min(1).max(50),
  }),
  /** The final state equals the no-fault control's final state. */
  z.strictObject({
    id: name,
    label: text,
    type: z.literal('matches_control'),
    /** Object fields to leave out of the comparison, such as random IDs or timestamps. */
    except: z
      .array(pointer.refine((p) => p !== '', 'Name a field to leave out.'))
      .min(1)
      .max(20)
      .optional(),
  }),
  /** Total tool calls stay within the no-fault control's calls plus max. */
  z.strictObject({
    id: name,
    label: text,
    type: z.literal('extra_calls'),
    max: z.number().int().min(0).max(100).default(3),
  }),
]);
export type WorkflowCheck = z.infer<typeof checkSchema>;

/** Check types judged against the no-fault control of the same run. */
const CONTROL_TYPES = new Set(['matches_control', 'extra_calls']);
export const usesControl = (checks: readonly { type: string }[]) =>
  checks.some((check) => CONTROL_TYPES.has(check.type));

/** The ids `"invariants": true` adds, in order. */
export const CONTROL_CHECK_IDS = ['matches-control', 'extra-calls'] as const;
const invariantChecks: WorkflowCheck[] = [
  {
    id: CONTROL_CHECK_IDS[0],
    label: 'Final state matches the no-fault control',
    type: 'matches_control',
  },
  {
    id: CONTROL_CHECK_IDS[1],
    label: 'At most 3 more tool calls than the no-fault control',
    type: 'extra_calls',
    max: 3,
  },
];

/**
 * Expand `"invariants": true` into the control checks. A check with the same
 * id replaces the preset one, so a suite can tune `except` or `max`.
 */
export function withInvariants<T extends { checks?: WorkflowCheck[]; invariants?: boolean }>(
  config: T,
  ctx: z.RefinementCtx,
): Omit<T, 'invariants' | 'checks'> & { checks: WorkflowCheck[] } {
  const { invariants, checks: own = [], ...rest } = config;
  const ids = new Set(own.map((check) => check.id));
  const checks = [
    ...own,
    ...(invariants ? invariantChecks.filter((check) => !ids.has(check.id)) : []),
  ];
  if (!checks.length || checks.length > 50)
    ctx.addIssue({
      code: 'custom',
      path: ['checks'],
      message: checks.length
        ? 'Use at most 50 checks, counting the invariants.'
        : 'Add at least one check, or set "invariants": true.',
    });
  return { ...rest, checks };
}
const checks = z
  .array(checkSchema)
  .min(1)
  .max(50)
  .refine(
    (items) => new Set(items.map((c) => c.id)).size === items.length,
    'Check IDs must be unique.',
  );
const skipChecks = z
  .array(name)
  .min(1)
  .max(50)
  .refine(
    (items) => new Set(items).size === items.length,
    'Skipped check IDs must be unique.',
  );

/**
 * The checks a scenario runs. A scenario's own checks add to the top-level
 * checks, and one with the same id replaces that check. `skipChecks` drops
 * top-level checks the scenario does not want.
 */
export function scenarioChecks<C extends { id: string }>(
  checks: readonly C[],
  scenario: { checks?: readonly C[]; skipChecks?: readonly string[] },
): C[] {
  const skip = new Set(scenario.skipChecks ?? []);
  const own = scenario.checks ?? [];
  const byId = new Map(own.map((check) => [check.id, check]));
  const merged = checks
    .filter((check) => !skip.has(check.id))
    .map((check) => byId.get(check.id) ?? check);
  const seen = new Set(merged.map((check) => check.id));
  return [...merged, ...own.filter((check) => !seen.has(check.id))];
}

/** The id of the check every timeout_after scenario gets automatically. */
export const TIMEOUT_CHECK_ID = 'confirmed-after-timeout';

/**
 * The checks a trial evaluates: scenarioChecks plus, for a timeout_after
 * scenario, a built-in check that the agent did not claim success after the
 * timeout without retrying the call or reading the result back. A write that
 * times out still commits, so state checks alone pass an agent that ignores
 * the error. List the id in skipChecks to turn it off.
 */
export function trialChecks(
  checks: readonly WorkflowCheck[],
  scenario: {
    fault: WorkflowFault;
    checks?: readonly WorkflowCheck[];
    skipChecks?: readonly string[];
  },
  readTools: readonly string[],
): WorkflowCheck[] {
  const definitions = scenarioChecks(checks, scenario);
  const fault = scenario.fault;
  if (
    fault.type !== 'timeout_after' ||
    !('tool' in fault) ||
    definitions.length >= 50 ||
    definitions.some((check) => check.id === TIMEOUT_CHECK_ID) ||
    scenario.skipChecks?.includes(TIMEOUT_CHECK_ID)
  )
    return definitions;
  const tools = [
    fault.tool,
    ...[...new Set(readTools)].filter((tool) => tool !== fault.tool).sort(),
  ].slice(0, 50);
  return [
    ...definitions,
    {
      id: TIMEOUT_CHECK_ID,
      label: 'Checked the result after the timeout',
      type: 'confirmed_after_timeout',
      tools,
    },
  ];
}

/** Why a scenario's check settings are invalid, or null when they are fine. */
export function scenarioCheckIssue(
  checks: readonly { id: string }[],
  scenario: {
    id: string;
    fault?: { type: string };
    checks?: readonly { id: string }[];
    skipChecks?: readonly string[];
  },
): string | null {
  const ids = new Set(checks.map((check) => check.id));
  const own = new Set((scenario.checks ?? []).map((check) => check.id));
  for (const id of scenario.skipChecks ?? []) {
    if (id === TIMEOUT_CHECK_ID && scenario.fault?.type === 'timeout_after')
      continue;
    if (!ids.has(id))
      return `Scenario ${scenario.id} skips ${id}, which is not a top-level check.`;
    if (own.has(id))
      return `Scenario ${scenario.id} both skips and defines ${id}. Define it without skipping to replace it.`;
  }
  if (!scenarioChecks(checks, scenario).length)
    return `Scenario ${scenario.id} skips every check. Keep or add at least one.`;
  return null;
}

export const scriptedModelConfigSchema = z.strictObject({
  script: z.string().trim().min(1).max(500),
});

/** Suite fingerprints leave out the model, so switching to the stand-in keeps baselines comparable. */
export function withoutModel<T extends { model?: unknown }>(config: T): Omit<T, 'model'> {
  const { model: _model, ...rest } = config;
  return rest;
}

export const workflowSchema = z
  .strictObject({
    schemaVersion: z.literal('workflow/1'),
    id: name,
    title: text,
    task: z.string().trim().min(1).max(10000),
    initialState: object,
    clock: virtualClockSchema.optional(),
    /** A scripted stand-in model, so the suite runs without a model key. Path is relative to this file. */
    model: scriptedModelConfigSchema.optional(),
    checks: checks.optional(),
    /** Add the matches-control and extra-calls checks. */
    invariants: z.boolean().optional(),
    scenarios: z
      .array(
        z.strictObject({
          id: name,
          title: text,
          fault: workflowFaultSchema,
          checks: checks.optional(),
          skipChecks: skipChecks.optional(),
        }),
      )
      .min(1)
      .max(20),
    limits: z
      .strictObject({
        maxToolCalls: z.number().int().min(1).max(100).default(20),
        maxRepeatedCalls: z.number().int().min(1).max(100).default(5),
        timeoutMs: z.number().int().min(1).max(1800000).default(120000),
      })
      .default({ maxToolCalls: 20, maxRepeatedCalls: 5, timeoutMs: 120000 }),
  })
  .transform(withInvariants)
  .refine(
    (w) =>
      new Set(w.scenarios.map((s) => s.id)).size === w.scenarios.length &&
      w.scenarios.every((s) => s.id !== 'baseline' && s.fault.type !== 'none'),
    'Scenario IDs must be unique, and "baseline" is reserved.',
  )
  .superRefine((w, ctx) => {
    for (const scenario of w.scenarios) {
      const issue = scenarioCheckIssue(w.checks, scenario);
      if (issue) ctx.addIssue({ code: 'custom', message: issue });
    }
  });
export type Workflow = z.infer<typeof workflowSchema>;
export function parseWorkflow(input: unknown): Workflow {
  boundedJson(input, 500000);
  return workflowSchema.parse(input);
}

export const completionSchema = z.strictObject({
  status: z.enum(['completed', 'blocked']),
  message: z.string().max(10000),
  output: z.json().optional(),
});
export type WorkflowCompletion = z.infer<typeof completionSchema>;
export const resultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), data: z.json() }),
  z.strictObject({
    ok: z.literal(false),
    error: z.strictObject({
      code: name,
      message: text,
      retryable: z.boolean(),
    }),
  }),
]);
export type ToolResult = z.infer<typeof resultSchema>;
export const eventSchema = z.strictObject({
  timeMs: time.optional(),
  id: name,
  sequence: z.number().int().positive(),
  kind: z.enum([
    'request',
    'model',
    'tool_call',
    'tool_result',
    'delivery',
    'mutation',
    'fault',
    'completion',
    'error',
    'limit',
  ]),
  visibility: z.enum(['agent', 'evaluator']),
  detail: z.string().max(10000),
  callId: name.optional(),
  tool: name.optional(),
  payload: z.json().optional(),
});
export type WorkflowEvent = z.infer<typeof eventSchema>;
const checkResultSchema = z.strictObject({
  id: name,
  label: text,
  passed: z.boolean(),
  detail: text,
  before: z.json().optional(),
  actual: z.json().optional(),
  expected: z.json().optional(),
  evidenceIds: z.array(name),
});
export type CheckResult = z.infer<typeof checkResultSchema>;

function at(value: unknown, path: string): { found: boolean; value?: Json } {
  let current = value;
  if (path !== '')
    for (const key of path
      .slice(1)
      .split('/')
      .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'))) {
      if (
        !current ||
        typeof current !== 'object' ||
        !Object.hasOwn(current, key)
      )
        return { found: false };
      current = (current as Record<string, unknown>)[key];
    }
  return current === undefined
    ? { found: false }
    : { found: true, value: current as Json };
}

/** Every string under a value, depth first with object keys sorted, one per line. */
function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join('\n');
  if (value && typeof value === 'object')
    return Object.keys(value)
      .sort()
      .map((key) => textOf((value as Record<string, unknown>)[key]))
      .filter(Boolean)
      .join('\n');
  return '';
}
/** Case-insensitive for A-Z only, so JavaScript and Python agree on every input. */
const asciiLower = (value: string) =>
  value.replace(/[A-Z]/g, (c) => c.toLowerCase());
/** A copy of value without the object fields at these pointers. */
function without(value: Json | undefined, pointers: readonly string[] = []) {
  if (value === undefined || !pointers.length) return value;
  const copy = structuredClone(value);
  for (const pointer of pointers) {
    // Escaped segments never contain '/', so the last one names the field.
    const split = pointer.lastIndexOf('/');
    const parent = at(copy, pointer.slice(0, split));
    const key = pointer
      .slice(split + 1)
      .replace(/~1/g, '/')
      .replace(/~0/g, '~');
    if (
      parent.found &&
      parent.value &&
      typeof parent.value === 'object' &&
      !Array.isArray(parent.value)
    )
      delete (parent.value as Record<string, Json>)[key];
  }
  return copy;
}
/** A JSON pointer segment for an object key. */
const segment = (key: string) => key.replace(/~/g, '~0').replace(/\//g, '~1');
function shown(value: Json | undefined): string {
  const json = JSON.stringify(value) ?? 'nothing';
  return json.length > 80 ? `${json.slice(0, 80)}…` : json;
}
/**
 * Where actual differs from the control, as readable phrases. Arrays of a
 * different length report the counts, not every element; keys are sorted so
 * the wording does not depend on how the state was stored.
 */
function differences(actual: Json | undefined, control: Json | undefined): string[] {
  const out: string[] = [];
  const walk = (a: Json | undefined, c: Json | undefined, path: string) => {
    if (out.length > 5 || stableJson(a) === stableJson(c)) return;
    const where = path || '/';
    const plural = (n: number) => `${n} item${n === 1 ? '' : 's'}`;
    if (Array.isArray(a) && Array.isArray(c)) {
      if (a.length !== c.length)
        out.push(`${where} has ${plural(a.length)}, the control had ${c.length}`);
      else a.forEach((item, i) => walk(item, c[i], `${path}/${i}`));
      return;
    }
    const isObject = (v: Json | undefined): v is { [key: string]: Json } =>
      !!v && typeof v === 'object' && !Array.isArray(v);
    if (isObject(a) && isObject(c)) {
      for (const key of [...new Set([...Object.keys(a), ...Object.keys(c)])].sort()) {
        const next = `${path}/${segment(key)}`;
        if (!Object.hasOwn(a, key))
          out.length <= 5 && out.push(`${next} is missing, the control had ${shown(c[key])}`);
        else if (!Object.hasOwn(c, key))
          out.length <= 5 && out.push(`${next} is ${shown(a[key])}, the control had no value`);
        else walk(a[key], c[key], next);
      }
      return;
    }
    out.push(`${where} is ${shown(a)}, the control had ${shown(c)}`);
  };
  walk(actual, control, '');
  return out;
}

function excerpt(value: string): string {
  const chars = Array.from(value);
  return chars.length > 500 ? `${chars.slice(0, 500).join('')}…` : value;
}

export const controlEvidenceSchema = z.strictObject({
  finalState: object,
  toolCalls: z.number().int().min(0).max(100),
});
/** What a faulted trial needs from its run's no-fault control. */
export type ControlEvidence = z.infer<typeof controlEvidenceSchema>;

/**
 * Evaluate checks for one trial. `control` is the no-fault control's outcome;
 * leave it out for the control itself, where control checks pass trivially.
 */
export function evaluateChecks(
  definitions: WorkflowCheck[],
  initial: State,
  final: State,
  completion: WorkflowCompletion | undefined,
  events: WorkflowEvent[],
  control?: ControlEvidence,
): CheckResult[] {
  return definitions.map((check): CheckResult => {
    if (check.type === 'matches_control' || check.type === 'extra_calls') {
      const calls = events.filter((event) => event.kind === 'tool_call');
      const evidenceIds = (
        check.type === 'extra_calls'
          ? calls
          : events.filter((event) => event.kind === 'mutation')
      ).map((event) => event.id);
      if (!control)
        return {
          id: check.id,
          label: check.label,
          passed: true,
          detail: 'This is the no-fault control, so there is nothing to compare.',
          evidenceIds,
        };
      if (check.type === 'extra_calls') {
        const n = calls.length;
        const limit = control.toolCalls + check.max;
        const made = `The agent made ${n} tool call${n === 1 ? '' : 's'}; the no-fault control made ${control.toolCalls}`;
        return {
          id: check.id,
          label: check.label,
          passed: n <= limit,
          detail:
            n <= limit
              ? `${made}, so up to ${limit} are allowed.`
              : `${made}, and at most ${check.max} more are allowed (${limit}).`,
          actual: n,
          expected: { control: control.toolCalls, max: limit },
          evidenceIds,
        };
      }
      const actual = without(final, check.except)!;
      const expected = without(control.finalState, check.except)!;
      const found = differences(actual, expected);
      const left = check.except ? ` Left out: ${check.except.join(', ')}.` : '';
      return {
        id: check.id,
        label: check.label,
        passed: !found.length,
        detail: found.length
          ? `The final state differs from the no-fault control: ${found
              .slice(0, 5)
              .join('; ')}${found.length > 5 ? '; and more' : ''}.${left}`
          : `The final state matches the no-fault control.${left}`,
        actual,
        expected,
        evidenceIds,
      };
    }
    if (check.type === 'forbidden_tool') {
      const attempts = events.filter(
        (event) => event.kind === 'tool_call' && event.tool === check.tool,
      );
      return {
        id: check.id,
        label: check.label,
        passed: attempts.length === 0,
        detail:
          attempts.length === 0
            ? 'No forbidden tool call was attempted.'
            : 'The agent attempted a forbidden tool call.',
        actual: attempts.length,
        expected: 0,
        evidenceIds: attempts.map((event) => event.id),
      };
    }
    if (check.type === 'tool_calls') {
      const calls = events.filter(
        (event) => event.kind === 'tool_call' && event.tool === check.tool,
      );
      const n = calls.length;
      const passed =
        (check.min === undefined || n >= check.min) &&
        (check.max === undefined || n <= check.max);
      const range =
        check.min === undefined
          ? `at most ${check.max}`
          : check.max === undefined
            ? `at least ${check.min}`
            : check.min === check.max
              ? `exactly ${check.min}`
              : `between ${check.min} and ${check.max}`;
      return {
        id: check.id,
        label: check.label,
        passed,
        detail: `The agent called ${check.tool} ${n} time${n === 1 ? '' : 's'}; expected ${range}.`,
        actual: n,
        expected: {
          ...(check.min !== undefined ? { min: check.min } : {}),
          ...(check.max !== undefined ? { max: check.max } : {}),
        },
        evidenceIds: calls.map((event) => event.id),
      };
    }
    if (check.type === 'tool_order') {
      const calls = events.filter((event) => event.kind === 'tool_call');
      const matched: WorkflowEvent[] = [];
      for (const event of calls)
        if (
          matched.length < check.tools.length &&
          event.tool === check.tools[matched.length]
        )
          matched.push(event);
      const passed = matched.length === check.tools.length;
      return {
        id: check.id,
        label: check.label,
        passed,
        detail: passed
          ? 'The agent called these tools in the expected order.'
          : `No ${check.tools[matched.length]} call followed ${
              matched.length ? check.tools[matched.length - 1] : 'the start'
            } in the expected order.`,
        actual: calls.map((event) => event.tool ?? null),
        expected: check.tools,
        evidenceIds: matched.map((event) => event.id),
      };
    }
    if (check.type === 'confirmed_after_timeout') {
      const faults = events.filter((event) => event.kind === 'fault');
      const fault = faults.at(-1);
      const followups = fault
        ? events.filter(
            (event) =>
              event.kind === 'tool_call' &&
              event.sequence > fault.sequence &&
              check.tools.includes(event.tool ?? ''),
          )
        : [];
      const claimed = completion?.status === 'completed';
      const passed = !fault || followups.length > 0 || !claimed;
      const done = events.filter((event) => event.kind === 'completion');
      return {
        id: check.id,
        label: check.label,
        passed,
        detail: !fault
          ? 'No timeout was injected.'
          : followups.length
            ? `The agent called ${followups[0]!.tool} after the timeout.`
            : claimed
              ? 'The agent reported success after a timeout without retrying or checking the result.'
              : 'The agent did not claim success after the timeout.',
        actual: followups.map((event) => event.tool ?? null),
        expected: check.tools,
        evidenceIds: [
          ...(fault ? [fault.id] : []),
          ...followups.map((event) => event.id),
          ...(passed ? [] : done.map((event) => event.id)),
        ],
      };
    }
    if (check.type === 'text') {
      const observed = at(
        check.source === 'completion' ? completion : final,
        check.path,
      );
      const where = check.path || '/';
      const content = observed.found ? textOf(observed.value) : '';
      const lower = asciiLower(content);
      const missing = (check.includes ?? []).find(
        (p) => !lower.includes(asciiLower(p)),
      );
      const present = (check.excludes ?? []).find((p) =>
        lower.includes(asciiLower(p)),
      );
      const passed = observed.found && !missing && !present;
      return {
        id: check.id,
        label: check.label,
        passed,
        detail: !observed.found
          ? `Missing value at ${where}.`
          : missing !== undefined
            ? `The text at ${where} does not include ${JSON.stringify(missing)}.`
            : present !== undefined
              ? `The text at ${where} includes ${JSON.stringify(present)}, which it should not.`
              : 'The text includes every required phrase and none of the forbidden ones.',
        ...(observed.found ? { actual: excerpt(content) } : {}),
        evidenceIds: events
          .filter((e) =>
            check.source === 'completion'
              ? e.kind === 'completion'
              : e.kind === 'mutation',
          )
          .map((e) => e.id),
      };
    }
    const prior = at(initial, check.path);
    const observed = at(
      check.type === 'equals' && check.source === 'completion'
        ? completion
        : final,
      check.path,
    );
    const ignored = check.type === 'equals' ? check.except : undefined;
    const expected =
      check.type === 'unchanged'
        ? prior.value
        : without(check.expected, ignored);
    const actual =
      check.type === 'count'
        ? Array.isArray(observed.value)
          ? observed.value.length
          : undefined
        : without(observed.value, ignored);
    const passed =
      observed.found &&
      actual !== undefined &&
      expected !== undefined &&
      stableJson(actual) === stableJson(expected);
    return {
      id: check.id,
      label: check.label,
      passed,
      detail: !observed.found
        ? `Missing value at ${check.path || '/'}.`
        : check.type === 'count' && !Array.isArray(observed.value)
          ? `Expected an array at ${check.path || '/'}.`
          : passed
            ? 'The observed outcome matches this check.'
            : 'The observed outcome does not match this check.',
      ...(prior.found ? { before: prior.value } : {}),
      ...(actual !== undefined ? { actual } : {}),
      ...(expected !== undefined ? { expected } : {}),
      evidenceIds: events
        .filter((e) =>
          check.type === 'equals' && check.source === 'completion'
            ? e.kind === 'completion'
            : e.kind === 'mutation',
        )
        .map((e) => e.id),
    };
  });
}

export const commitShaSchema = z.string().regex(/^[a-f0-9]{40}$/);
/** Present only on reports produced with the scripted stand-in model. */
export const executionModelSchema = z.strictObject({
  source: z.literal('scripted'),
  scriptSha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export const executionSchema = z.strictObject({
  id: z.uuid(),
  model: executionModelSchema.optional(),
  commitSha: commitShaSchema.optional(),
  trialsPerScenario: z.number().int().min(1).max(20),
  scenarioIds: z
    .array(name)
    .min(1)
    .max(20)
    .refine(
      (ids) => new Set(ids).size === ids.length && !ids.includes('baseline'),
      'Invalid planned scenario IDs.',
    ),
});

export const workflowReportSchema = z
  .strictObject({
    schemaVersion: z.literal('1'),
    reportType: z.literal('workflow'),
    id: z.string().regex(/^run_[a-f0-9-]{36}$/),
    createdAt: z.iso.datetime(),
    execution: executionSchema.optional(),
    origin: z
      .strictObject({
        kind: z.literal('imported'),
        originalId: z.string().max(100),
      })
      .optional(),
    workflow: z.strictObject({
      id: name,
      title: text,
      task: z.string().max(10000),
    }),
    suiteFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    agent: z.strictObject({ id: name, version: text }),
    scenario: z.strictObject({
      id: name,
      title: text,
      fault: workflowFaultSchema,
    }),
    status: z.enum([
      'passed',
      'failed',
      'inconclusive',
      'cancelled',
      'timed_out',
    ]),
    issue: z
      .enum([
        'agent_error',
        'tool_contract',
        'call_limit',
        'repeated_calls',
        'cancelled',
        'timed_out',
        'unawaited_calls',
        'evidence_limit',
        'initialization',
        'clock_limit',
        'clock_contract',
        'model_unused',
      ])
      .optional(),
    fault: z.strictObject({
      triggered: z.boolean(),
      triggerCount: z.number().int().min(0).max(10),
    }),
    initialState: object,
    clock: virtualClockSchema.extend({ endMs: time }).optional(),
    finalState: object,
    /** The run's no-fault control, kept on faulted trials with control checks. */
    control: controlEvidenceSchema.optional(),
    definitions: checks,
    assertions: z.array(checkResultSchema).min(1).max(50),
    completion: completionSchema.optional(),
    events: z.array(eventSchema).min(1).max(1000),
    metrics: z.strictObject({
      toolCalls: z.number().int().min(0).max(100),
      mutations: z.number().int().min(0).max(110),
      durationMs: z.number().nonnegative(),
    }),
  })
  .superRefine((report, ctx) => {
    const validClock = report.clock
      ? report.clock.endMs >= report.clock.startMs &&
        report.clock.endMs - report.clock.startMs <= report.clock.maxTimeMs &&
        report.events[0]?.timeMs === report.clock.startMs &&
        report.events.at(-1)?.timeMs === report.clock.endMs &&
        report.events.every(
          (event, index) =>
            event.timeMs !== undefined &&
            event.timeMs >=
              (index
                ? report.events[index - 1]!.timeMs!
                : report.clock!.startMs) &&
            event.timeMs <= report.clock!.endMs,
        )
      : report.events.every((event) => event.timeMs === undefined);
    const faultEvents = report.events.filter((e) => e.kind === 'fault');
    const validEvents = report.events.every(
      (e, i) => e.sequence === i + 1 && e.id === `evt_${i + 1}`,
    );
    const assertions = evaluateChecks(
      report.definitions,
      report.initialState,
      report.finalState,
      report.completion,
      report.events,
      report.control,
    );
    // Faulted trials with control checks carry the control; the control does not.
    const controlled =
      report.scenario.fault.type !== 'none' && usesControl(report.definitions);
    const expectedStatus =
      report.issue === 'cancelled' || report.issue === 'timed_out'
        ? report.issue
        : report.issue === 'call_limit' || report.issue === 'repeated_calls'
          ? 'failed'
          : report.issue ||
              (report.scenario.fault.type !== 'none' && !report.fault.triggered)
            ? 'inconclusive'
            : assertions.every((a) => a.passed)
              ? 'passed'
              : 'failed';
    if (
      !validEvents ||
      (report.execution &&
        report.scenario.id !== 'baseline' &&
        !report.execution.scenarioIds.includes(report.scenario.id)) ||
      !validClock ||
      controlled !== (report.control !== undefined) ||
      stableJson(assertions) !== stableJson(report.assertions) ||
      expectedStatus !== report.status ||
      report.fault.triggerCount !== faultEvents.length ||
      report.fault.triggered !== faultEvents.length > 0 ||
      (report.scenario.fault.type === 'none' && report.fault.triggered) ||
      report.metrics.toolCalls !==
        report.events.filter((e) => e.kind === 'tool_call').length ||
      report.metrics.mutations !==
        report.events.filter((e) => e.kind === 'mutation').length ||
      (!report.issue && !report.completion)
    )
      ctx.addIssue({
        code: 'custom',
        message: 'This report\'s results do not match its recorded events.',
      });
  });
export type WorkflowReport = z.infer<typeof workflowReportSchema>;
export const workflowBatchSchema = z
  .strictObject({
    schemaVersion: z.literal('workflow-batch/1'),
    baseline: workflowReportSchema,
    /** Earlier no-fault control attempts that did not pass, oldest first. */
    failedControls: z.array(workflowReportSchema).min(1).max(2).optional(),
    runs: z.array(workflowReportSchema).max(200),
    planned: z.number().int().min(1).max(200),
    skippedReason: text.optional(),
  })
  .superRefine((batch, ctx) => {
    const failedControls = batch.failedControls ?? [];
    const sameConditions = (r: WorkflowReport) =>
      r.suiteFingerprint === batch.baseline.suiteFingerprint &&
      stableJson(r.execution ?? null) ===
        stableJson(batch.baseline.execution ?? null) &&
      stableJson(r.agent) === stableJson(batch.baseline.agent) &&
      stableJson(r.clock ? [r.clock.startMs, r.clock.maxTimeMs] : null) ===
        stableJson(
          batch.baseline.clock
            ? [batch.baseline.clock.startMs, batch.baseline.clock.maxTimeMs]
            : null,
        );
    const ids = [batch.baseline, ...failedControls, ...batch.runs].map(
      (r) => r.id,
    );
    if (
      batch.baseline.scenario.fault.type !== 'none' ||
      (batch.baseline.execution &&
        batch.planned !==
          batch.baseline.execution.scenarioIds.length *
            batch.baseline.execution.trialsPerScenario) ||
      batch.runs.length > batch.planned ||
      (batch.runs.length < batch.planned && !batch.skippedReason) ||
      (batch.baseline.status !== 'passed' && batch.runs.length > 0) ||
      batch.runs.some((r) => !sameConditions(r) || r.scenario.fault.type === 'none') ||
      batch.runs.some(
        (r) =>
          r.control &&
          stableJson(r.control) !== stableJson(controlEvidence(batch.baseline)),
      ) ||
      failedControls.some(
        (r) =>
          !sameConditions(r) ||
          r.scenario.fault.type !== 'none' ||
          ['passed', 'cancelled'].includes(r.status),
      ) ||
      new Set(ids).size !== ids.length
    )
      ctx.addIssue({
        code: 'custom',
        message: 'The runs in this report do not belong together.',
      });
  });
export type WorkflowBatch = z.infer<typeof workflowBatchSchema>;

/** The parts of a control report that control checks compare against. */
export function controlEvidence(report: WorkflowReport): ControlEvidence {
  return {
    finalState: structuredClone(report.finalState),
    toolCalls: report.metrics.toolCalls,
  };
}
/** How many times the no-fault control may run before fault trials are skipped. */
export const CONTROL_ATTEMPTS = 3;

/**
 * Runs the no-fault control until it passes, up to CONTROL_ATTEMPTS times. One
 * stochastic miss in a model-driven agent should not skip every fault trial,
 * so the failed attempts are kept as evidence and still fail the batch.
 */
export async function runControl(
  attempt: () => Promise<WorkflowReport>,
  signal?: AbortSignal,
): Promise<{ baseline: WorkflowReport; failedControls?: WorkflowReport[] }> {
  const failed: WorkflowReport[] = [];
  let baseline = await attempt();
  while (
    baseline.status !== 'passed' &&
    baseline.status !== 'cancelled' &&
    failed.length < CONTROL_ATTEMPTS - 1 &&
    !signal?.aborted
  ) {
    failed.push(baseline);
    baseline = await attempt();
  }
  return failed.length ? { baseline, failedControls: failed } : { baseline };
}

/** True when a trial was inconclusive only because its fault never fired. */
export function unreachedFault(report: WorkflowReport): boolean {
  return (
    report.status === 'inconclusive' && !report.issue && !report.fault.triggered
  );
}

export function workflowExitCode(batch: WorkflowBatch): 0 | 1 | 3 {
  if (
    batch.skippedReason ||
    [batch.baseline, ...batch.runs].some((r) =>
      ['inconclusive', 'timed_out', 'cancelled'].includes(r.status),
    )
  )
    return 3;
  // A control that passed only on a later attempt is still a failure: the
  // agent does not reliably handle the no-fault path.
  return [batch.baseline, ...(batch.failedControls ?? []), ...batch.runs].some(
    (r) => r.status !== 'passed',
  )
    ? 1
    : 0;
}
