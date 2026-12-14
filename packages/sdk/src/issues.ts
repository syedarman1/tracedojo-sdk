// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import type { z } from 'zod';

type Issue = z.core.$ZodIssue;

/** Fields that take a command as an argument array. */
const COMMANDS = new Set(['command', 'probe', 'reset']);

/** For a union, the branch whose issues are fewest: the shape the input was closest to. */
function closest(issue: Issue & { code: 'invalid_union' }): Issue[] | undefined {
  const branches = issue.errors.filter((branch) => branch.length);
  if (!branches.length) return undefined;
  const best = branches.reduce((a, b) => (b.length < a.length ? b : a));
  return best.map((inner) => ({ ...inner, path: [...issue.path, ...inner.path] }) as Issue);
}

/** What is wrong, in words. Zod's messages name types and our own rules, never the input's values. */
function reason(issue: Issue): string {
  const last = issue.path.at(-1);
  switch (issue.code) {
    case 'unrecognized_keys':
      return `unknown field${issue.keys.length === 1 ? '' : 's'} ${issue.keys.map((key) => `'${key}'`).join(', ')}`;
    case 'invalid_type':
      if (typeof last === 'string' && COMMANDS.has(last))
        return `${last} must be an array of strings, such as ["node", "server.mjs"]`;
      return issue.message;
    case 'invalid_union': {
      const options = (issue as { options?: unknown[] }).options;
      if (Array.isArray(options) && options.length)
        return `expected one of ${options.map(String).join(', ')}`;
      return issue.message;
    }
    default:
      return issue.message;
  }
}

/**
 * Lines that say where a config is wrong and why, such as
 * "scenarios/0/fault/type: expected one of none, timeout_after, ..." or
 * "unknown field 'bogus'". At most `limit` lines, then how many more.
 */
export function describeIssues(error: z.ZodError, limit = 3): string[] {
  const issues: Issue[] = [];
  for (const issue of error.issues) {
    const inner = issue.code === 'invalid_union' ? closest(issue) : undefined;
    issues.push(...(inner ?? [issue]));
  }
  const lines = issues.slice(0, limit).map((issue) => {
    const where = issue.path.map(String).join('/');
    return where ? `${where}: ${reason(issue)}` : reason(issue);
  });
  if (issues.length > limit) lines.push(`and ${issues.length - limit} more`);
  return lines;
}
