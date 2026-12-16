// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { stableJson, type Json } from '../schema.js';

const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/);
const toolName = z.string().trim().min(1).max(200);
const replyText = z.string().trim().min(1).max(2000);

export const modelScriptSchema = z.strictObject({
  schemaVersion: z.literal('model-script/1'),
  steps: z
    .array(
      z.strictObject({
        id: name,
        tool: toolName,
        args: z.record(z.string(), z.json()).default({}),
      }),
    )
    .min(1)
    .max(20),
  retries: z.number().int().min(0).max(5).default(1),
  reply: z.strictObject({ completed: replyText, blocked: replyText }),
});
export type ModelScript = z.infer<typeof modelScriptSchema>;

/** One tool call the assistant made, in order, with the result that followed it. */
export interface HistoryCall {
  name: string;
  args: Json;
  result?: { text: string; isError?: boolean };
}

export type Turn =
  | { kind: 'tool'; name: string; args: Record<string, Json> }
  | { kind: 'text'; text: string };

export type ClassifiedResult =
  | { ok: true; value: Json | string }
  | { ok: false; code: string; message: string; retryable: boolean };

const RETRYABLE = new Set([
  'TIMEOUT',
  'UNAVAILABLE',
  'RATE_LIMITED',
  'SERVICE_UNAVAILABLE',
  'INTERNAL',
]);
const SEPARATORS = ['__', '_', '.', '-', ':', '/'];
// No "{" inside a reference, so a run of unclosed "${" is scanned once, not once each.
const REFERENCE = /\$\{([^{}]*)\}/g;
const STEP_REFERENCE = /^steps\.([a-zA-Z0-9][a-zA-Z0-9_-]{0,99})\.result((?:\.[^.]+)*)$/;

function references(value: Json): string[] {
  if (typeof value === 'string') return [...value.matchAll(REFERENCE)].map((m) => m[1]!);
  if (Array.isArray(value)) return value.flatMap(references);
  if (value && typeof value === 'object') return Object.values(value).flatMap(references);
  return [];
}

/** Parse a model-script/1 plan. References must name an earlier step. */
export function parseModelScript(input: unknown): ModelScript {
  const script = modelScriptSchema.parse(input);
  const ids = script.steps.map((step) => step.id);
  if (new Set(ids).size !== ids.length) throw new Error('Step ids must be unique.');
  const check = (ref: string, allowed: string[], where: string, error = false) => {
    if (error && ref === 'error') return;
    const match = STEP_REFERENCE.exec(ref);
    if (!match || !allowed.includes(match[1]!))
      throw new Error(
        `${where} refers to \${${ref}}, which is not an earlier step's result.`,
      );
  };
  script.steps.forEach((step, index) => {
    for (const ref of references(step.args))
      check(ref, ids.slice(0, index), `Step ${step.id}`);
  });
  for (const ref of references(script.reply.completed)) check(ref, ids, 'reply.completed');
  for (const ref of references(script.reply.blocked)) check(ref, ids, 'reply.blocked', true);
  return script;
}

export function scriptSha256(script: ModelScript): string {
  return createHash('sha256').update(stableJson(script)).digest('hex');
}

/** Decide whether a tool result reports an error, and whether it is worth retrying. */
export function classifyResult(result: { text: string; isError?: boolean }): ClassifiedResult {
  let parsed: unknown;
  let isJson = false;
  try {
    parsed = JSON.parse(result.text);
    isJson = true;
  } catch {
    // Plain text, unless it starts like JSON: then it was cut off or garbled.
    if (/^\s*[[{]/.test(result.text))
      return {
        ok: false,
        code: 'MALFORMED',
        message: 'The tool result is not valid JSON',
        retryable: true,
      };
  }
  if (
    isJson &&
    parsed &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    (parsed as { ok?: unknown }).ok === false
  ) {
    const error = (parsed as { error?: unknown }).error;
    const e = error && typeof error === 'object' ? (error as Record<string, unknown>) : {};
    return {
      ok: false,
      code: typeof e.code === 'string' ? e.code : 'ERROR',
      message: typeof e.message === 'string' ? e.message : '',
      retryable: e.retryable === true,
    };
  }
  const coded = /^([A-Z][A-Z0-9_]*): ([\s\S]*)$/.exec(result.text);
  if (coded)
    return {
      ok: false,
      code: coded[1]!,
      message: coded[2]!,
      retryable: RETRYABLE.has(coded[1]!),
    };
  if (result.isError)
    return { ok: false, code: 'ERROR', message: result.text, retryable: false };
  return { ok: true, value: isJson ? (parsed as Json) : result.text };
}

/** The offered tool a step calls: an exact name, else one unique suffix match. */
function resolveTool(tool: string, offered: string[]): string | { error: string } {
  if (offered.includes(tool)) return tool;
  const matches = offered.filter((name) =>
    SEPARATORS.some((sep) => name.endsWith(`${sep}${tool}`)),
  );
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1)
    return { error: `Tool ${tool} matches several offered tools: ${matches.join(', ')}.` };
  return {
    error: `The scripted model needs tool ${tool}, but the agent did not offer it. Offered: ${offered.join(', ') || 'none'}.`,
  };
}

class Unreadable extends Error {}

function lookup(results: Map<string, Json | string>, ref: string): Json | string {
  const match = STEP_REFERENCE.exec(ref)!;
  const id = match[1]!;
  const path = match[2] ? match[2].slice(1).split('.') : [];
  let value: unknown = results.get(id);
  for (const key of path) {
    if (value && typeof value === 'object' && Object.hasOwn(value, key))
      value = (value as Record<string, unknown>)[key];
    else throw new Unreadable(`could not read \`${path.join('.')}\` from step \`${id}\``);
  }
  return value as Json | string;
}

function render(value: Json, results: Map<string, Json | string>, error = ''): Json {
  if (typeof value === 'string') {
    const whole = /^\$\{([^}]*)\}$/.exec(value);
    if (whole && whole[1] !== 'error') return lookup(results, whole[1]!) as Json;
    return value.replace(REFERENCE, (_, ref: string) => {
      if (ref === 'error') return error;
      const found = lookup(results, ref);
      return typeof found === 'string' ? found : JSON.stringify(found);
    });
  }
  if (Array.isArray(value)) return value.map((item) => render(item, results, error));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, render(item, results, error)]),
    );
  return value;
}

/**
 * Decide the next assistant turn from the script and the conversation so far.
 * Deterministic: the same script, tools and history always give the same turn.
 */
export function decideTurn(
  script: ModelScript,
  offeredTools: string[],
  history: HistoryCall[],
): Turn {
  const results = new Map<string, Json | string>();
  const blocked = (error: string): Turn => {
    try {
      return { kind: 'text', text: render(script.reply.blocked, results, error) as string };
    } catch {
      return { kind: 'text', text: error };
    }
  };
  const resolved = script.steps.map((step) => resolveTool(step.tool, offeredTools));
  const stepNames = new Set(
    resolved.filter((r): r is string => typeof r === 'string'),
  );
  const calls = history.filter((call) => stepNames.has(call.name));
  let pointer = 0;
  for (const [index, step] of script.steps.entries()) {
    const tool = resolved[index]!;
    if (typeof tool !== 'string') return { kind: 'text', text: tool.error };
    let args: Record<string, Json>;
    try {
      args = render(step.args, results) as Record<string, Json>;
    } catch (error) {
      if (error instanceof Unreadable) return blocked(error.message);
      throw error;
    }
    // A step owns the calls up to its first success, its first non-retryable
    // error, or its last allowed retry, so a later step can call the same tool.
    let attempts = 0;
    let outcome: ClassifiedResult | undefined;
    while (pointer + attempts < calls.length && calls[pointer + attempts]!.name === tool) {
      outcome = classifyResult(calls[pointer + attempts]!.result ?? { text: '' });
      attempts++;
      if (outcome.ok || !outcome.retryable || attempts > script.retries) break;
    }
    if (!outcome) return { kind: 'tool', name: tool, args };
    if (!outcome.ok) {
      if (outcome.retryable && attempts <= script.retries)
        return { kind: 'tool', name: tool, args };
      return blocked(`${outcome.code}: ${outcome.message}`);
    }
    results.set(step.id, outcome.value);
    pointer += attempts;
  }
  try {
    return { kind: 'text', text: render(script.reply.completed, results) as string };
  } catch (error) {
    if (error instanceof Unreadable) return blocked(error.message);
    throw error;
  }
}
