// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import type { Json } from '../schema.js';
import { matches, parsePointer } from '../server/retry.js';

type JsonObject = { [key: string]: Json };
const isObject = (value: unknown): value is JsonObject => !!value && typeof value === 'object' && !Array.isArray(value);

/** Every list length and every value in a state, by path with `*` for a row, in no order. */
interface Profile {
  sizes: Map<string, number>;
  values: Map<string, string[]>;
}

/** A state in two parts: rows this run added that hold an event ID, and the rest. */
export interface Snapshot {
  main: Profile;
  eventRows: Profile;
}

export interface Change {
  path: string;
  /** A sentence ending: "had 1 row" and "it had 2", or "was 100" and "it was 200". */
  once: string;
  after: string;
}

const EVENT = '<event ID>';
const escape = (key: string) => key.replace(/~/g, '~0').replace(/\//g, '~1');

/**
 * Text counts here, since a subscription status is text. Rows are compared as a
 * set, not by position, because events can arrive in another order. Event IDs
 * read as one placeholder, because every run sends new ones.
 *
 * A row the run added that holds an event ID may be a log of deliveries, where
 * a second row is right, or a credit, where it is the bug. Those rows are kept
 * apart unless `compare` names their list.
 */
export function snapshot(
  state: Json,
  start: Json,
  ids: string[],
  rule: { ignore?: string[]; compare?: string[] },
): Snapshot {
  const ignore = (rule.ignore ?? []).map(parsePointer);
  const compare = (rule.compare ?? []).map(parsePointer);
  const empty = (): Profile => ({ sizes: new Map(), values: new Map() });
  const result: Snapshot = { main: empty(), eventRows: empty() };
  const plain = (text: string) => ids.reduce((out, id) => out.replaceAll(id, EVENT), text);
  const holdsEvent = (key: string, row: Json) => {
    const text = `${key} ${JSON.stringify(row)}`;
    return ids.some((id) => text.includes(id));
  };

  const walk = (value: Json, before: Json | undefined, at: string[], path: string, into: Profile) => {
    if (ignore.some((pattern) => matches(pattern, at))) return;
    // An object of objects is a list keyed by ID, except at the top, where the keys are table names.
    const isMap =
      at.length > 0 && isObject(value) && Object.values(value).every(isObject);
    if (Array.isArray(value) || isMap) {
      const rows = Object.entries(value as JsonObject);
      const had = before && typeof before === 'object' ? Object.keys(before).length : 0;
      const split = into === result.main && rows.length > had && !compare.some((pattern) => matches(pattern, at));
      const list = `${path}/*`;
      into.sizes.set(path, into.sizes.get(path) ?? 0);
      for (const [key, row] of rows) {
        const target = split && holdsEvent(isMap ? key : '', row) ? result.eventRows : into;
        target.sizes.set(path, (target.sizes.get(path) ?? 0) + 1);
        walk(row, (before as JsonObject | undefined)?.[key], [...at, key], list, target);
      }
    } else if (isObject(value)) {
      for (const [key, item] of Object.entries(value))
        walk(item, isObject(before) ? before[key] : undefined, [...at, key], `${path}/${escape(key)}`, into);
    } else {
      const text = JSON.stringify(typeof value === 'string' ? plain(value) : value);
      into.values.set(path, [...(into.values.get(path) ?? []), text]);
    }
  };
  walk(state, start, [], '', result.main);
  return result;
}

const minus = (a: string[], b: string[]) => {
  const left = [...b];
  return a.filter((item) => {
    const i = left.indexOf(item);
    if (i < 0) return true;
    left.splice(i, 1);
    return false;
  });
};
const short = (text: string) => (text.length > 80 ? `${text.slice(0, 77)}...` : text);
const shown = (values: string[]) =>
  values.length ? values.slice(0, 3).map(short).join(', ') + (values.length > 3 ? ', ...' : '') : 'missing';
const rows = (n: number) => `${n} row${n === 1 ? '' : 's'}`;

/** What differs between two profiles, list lengths first. `noise` paths are left out. */
export function changes(once: Profile, after: Profile, noise: Set<string> = new Set()): Change[] {
  const found: Change[] = [];
  const resized: string[] = [];
  for (const path of new Set([...once.sizes.keys(), ...after.sizes.keys()])) {
    const a = once.sizes.get(path) ?? 0;
    const b = after.sizes.get(path) ?? 0;
    if (a === b || resized.some((list) => path.startsWith(`${list}/`))) continue;
    resized.push(path);
    found.push({ path, once: `had ${rows(a)}`, after: `it had ${b}` });
  }
  for (const path of new Set([...once.values.keys(), ...after.values.keys()])) {
    // A longer or shorter list already explains the values inside it.
    if (noise.has(path) || resized.some((list) => path.startsWith(`${list}/`))) continue;
    const a = once.values.get(path) ?? [];
    const b = after.values.get(path) ?? [];
    const gone = minus(a, b);
    const added = minus(b, a);
    if (gone.length || added.length) found.push({ path, once: `was ${shown(gone)}`, after: `it was ${shown(added)}` });
  }
  return found;
}

/** How many list lengths and value paths a pass rests on. */
export const checkedPaths = (profile: Profile, noise: Set<string>) =>
  profile.sizes.size + [...profile.values.keys()].filter((path) => !noise.has(path)).length;
