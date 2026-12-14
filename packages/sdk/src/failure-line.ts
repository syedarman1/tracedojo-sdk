// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { isDeepStrictEqual } from "node:util";

const LIMIT = 80;

function short(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > LIMIT ? `${text.slice(0, LIMIT - 3)}...` : text;
}

/** Items of `from` with no match in `against`, counting duplicates. */
function unmatched(from: unknown[], against: unknown[]): unknown[] {
  const pool = [...against];
  const left: unknown[] = [];
  for (const item of from) {
    const at = pool.findIndex((candidate) => isDeepStrictEqual(candidate, item));
    if (at === -1) left.push(item);
    else pool.splice(at, 1);
  }
  return left;
}

function listed(name: string, items: unknown[]): string {
  if (!items.length) return "";
  const more = items.length > 1 ? ` and ${items.length - 1} more` : "";
  return ` ${name}: ${short(items[0])}${more}.`;
}

/**
 * A failed check with its numbers, e.g. "Refunds: expected 1, observed 2."
 * preferDetail prints the check's own sentence instead: matches_control and
 * extra_calls compare whole states and call counts, which JSON cut to a line hides.
 */
export function failureLine(
  check: {
    label: string;
    detail: string;
    expected?: unknown;
    actual?: unknown;
  },
  { preferDetail = false }: { preferDetail?: boolean } = {},
): string {
  if (preferDetail || !("expected" in check) || !("actual" in check))
    return `${check.label}: ${check.detail}`;
  const { expected, actual } = check;
  const full = `${JSON.stringify(expected)}${JSON.stringify(actual)}`;
  // Long lists cut off at the same point look identical, so say what differs.
  if (Array.isArray(expected) && Array.isArray(actual) && full.length > LIMIT) {
    const extra = unmatched(actual, expected);
    const missing = unmatched(expected, actual);
    if (extra.length || missing.length)
      return `${check.label}: expected ${expected.length} items, observed ${actual.length}.${listed("Extra", extra)}${listed("Missing", missing)}`;
  }
  return `${check.label}: expected ${short(expected)}, observed ${short(actual)}.`;
}
