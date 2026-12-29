// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import type { Json } from './schema.js';
import { sanitizeJson } from './privacy.js';

export type TraceProvider = 'langsmith' | 'otel' | 'json';

export interface TraceDraft {
  schemaVersion: 'workflow-draft/1';
  status: 'needs_review';
  source: {
    provider: TraceProvider;
    traceId: string;
    rootRunId: string;
    name: string;
  };
  taskCandidate: string;
  observedCalls: ObservedCall[];
  required: string[];
}

export interface ObservedCall {
  id: string;
  name: string;
  inputs: Record<string, Json>;
  outputs?: Json;
  error?: string;
}

export const MAX_TRACE_SPANS = 500;

/** Shared review steps: a recorded trace never establishes expected outcomes. */
const required = [
  'Review the task and tool inputs. A recorded output shows what happened, not what should happen.',
  'Add the starting data and write simulated versions of the tools.',
  'Add checks for the expected result and choose which tool failure to cause.',
];

/** Redacts a draft and refuses one whose redaction would merge distinct tools. */
export function finishDraft(
  source: TraceDraft['source'],
  taskCandidate: string,
  calls: ObservedCall[],
): TraceDraft {
  if (!calls.length)
    throw new Error(
      'No tool calls found. Export a complete agent trace including tool spans.',
    );
  const draft: TraceDraft = {
    schemaVersion: 'workflow-draft/1',
    status: 'needs_review',
    source,
    taskCandidate,
    observedCalls: calls.map((call) => ({
      id: call.id,
      name: call.name,
      inputs: call.inputs,
      ...(call.outputs !== undefined ? { outputs: call.outputs } : {}),
      ...(call.error ? { error: call.error } : {}),
    })),
    required,
  };
  const sanitized = sanitizeJson(draft) as unknown as TraceDraft;
  if (
    new Set(calls.map((call) => call.name)).size !==
    new Set(sanitized.observedCalls.map((call) => call.name)).size
  )
    throw new Error(
      'Hiding private data would make two different tool names look the same. Rename them before export.',
    );
  return sanitized;
}

/** Tool arguments are recorded as objects or JSON strings; wrap anything else. */
export function asInputs(value: unknown): Record<string, Json> {
  const parsed = typeof value === 'string' ? parseMaybeJson(value) : value;
  if (parsed === undefined || parsed === null || parsed === '') return {};
  if (typeof parsed === 'object' && !Array.isArray(parsed))
    return parsed as Record<string, Json>;
  return { value: parsed as Json };
}

/** Tool results are often JSON serialized into a string attribute or message. */
export function parseMaybeJson(value: string): Json {
  const text = value.trim();
  if (!/^[[{"]/.test(text)) return value;
  try {
    return JSON.parse(text) as Json;
  } catch {
    return value;
  }
}
