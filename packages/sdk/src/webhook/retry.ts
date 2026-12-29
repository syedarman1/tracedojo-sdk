// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { expandRecord } from '../proxy/config.js';
import type { Json } from '../schema.js';
import { BAD_INPUT, reserveOut, serverExitCode, type ServerHandler, type ServerVerdict } from '../server/report.js';
import { openState } from '../server/state.js';
import { changes, checkedPaths, snapshot, type Change } from './compare.js';
import { loadEvent, parseWebhookConfig, webhookConfigError, type LoadedEvent, type WebhookConfig } from './config.js';
import { accepted, deliver, newEventId, type Delivery, type Sign } from './deliver.js';

export interface WebhookCase {
  flow: string;
  case: string;
  verdict: ServerVerdict;
  /** Why, in a sentence a stranger can check against the states. */
  reason: string;
  /** Every event sent in this run, with each answer. Bodies and secrets are left out. */
  deliveries: Delivery[];
  /** The state after the reset, after one normal delivery, and after this case. */
  stateStart?: Json;
  stateOnce?: Json;
  stateAfter?: Json;
}

export interface WebhookReport {
  schemaVersion: 'webhook-report/1';
  id: string;
  cases: WebhookCase[];
}

type Flow = WebhookConfig['flows'][number];
/** One event and the ID this run gives it. */
type Sent = { event: LoadedEvent; id: string };
type CaseName = 'sent twice' | 'three at once' | 'new event, same object' | 'newest first';

const phrase: Record<CaseName, string> = {
  'sent twice': 'Sent twice',
  'three at once': 'Sent three times at once',
  'new event, same object': 'With a second event for the same object',
  'newest first': 'With the newest event arriving first',
};

/** Which cases apply. Only Stripe documents sending two events for one change. */
const casesFor = (flow: Flow, sign: Sign): CaseName[] => [
  'sent twice',
  'three at once',
  ...(sign.type === 'stripe' ? (['new event, same object'] as const) : []),
  ...(flow.events.length > 1 ? (['newest first'] as const) : []),
];

const list = (items: string[], max = 5) => items.slice(0, max).join(', ') + (items.length > max ? ', ...' : '');
const answer = (delivery: Delivery) => {
  const last = delivery.answers.at(-1)!;
  return typeof last === 'number' ? `HTTP ${last}` : last;
};

/**
 * For each flow: reset, deliver its events once in order and read the state.
 * Then deliver them again in the ways providers repeat and reorder events, and
 * compare each state with the first.
 */
export async function runWebhookCheck(config: WebhookConfig, options: { baseDir: string }): Promise<WebhookReport> {
  const base = resolve(options.baseDir);
  const sign: Sign = {
    type: config.sign.type,
    secret: 'secret' in config.sign ? expandRecord({ secret: config.sign.secret }).secret! : '',
  };
  // Read everything the config names first, so a typo stops the check before the state is touched.
  const flows = [];
  for (const flow of config.flows) {
    const events = [];
    for (const event of flow.events) events.push(await loadEvent(event, sign.type, base));
    for (const event of events) expandRecord(event.headers);
    flows.push({ flow, events });
  }
  const state = openState({ state: config.state }, base)!;
  const report: WebhookReport = { schemaVersion: 'webhook-report/1', id: config.id, cases: [] };
  const send = ({ event, id }: Sent) => deliver(config, sign, event, id);

  try {
    for (const { flow, events } of flows) {
      const names = casesFor(flow, sign);
      const done = new Set<string>();
      const add = (name: CaseName, verdict: ServerVerdict, reason: string, rest: Partial<WebhookCase> = {}) => {
        done.add(name);
        report.cases.push({ flow: flow.name, case: name, verdict, reason, deliveries: [], ...rest });
      };
      try {
        await checkFlow(flow, events, names, add);
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        for (const name of names)
          if (!done.has(name)) add(name, 'inconclusive', `The check stopped with an error: ${why}`);
      }
    }
    return report;
  } finally {
    await state.close().catch(() => undefined);
  }

  async function checkFlow(
    flow: Flow,
    events: LoadedEvent[],
    names: CaseName[],
    add: (name: CaseName, verdict: ServerVerdict, reason: string, rest?: Partial<WebhookCase>) => void,
  ) {
    /** New event IDs for every run, so an app that remembers them in memory starts fresh. */
    const number = (): Sent[] => events.map((event) => ({ event, id: newEventId(sign.type) }));
    const all = (verdict: ServerVerdict, reason: string, rest?: Partial<WebhookCase>) => {
      for (const name of names) add(name, verdict, reason, rest);
    };

    /** Reset, deliver once in order, and wait for the work to finish. */
    async function deliverOnce() {
      await state.reset!();
      const start: Json = await state.probe();
      const began = Date.now();
      const sent = number();
      const ids = sent.map(({ id }) => id);
      const deliveries: Delivery[] = [];
      for (const item of sent) {
        const delivery = await send(item);
        deliveries.push(delivery);
        if (!accepted(delivery)) return { start, began, deliveries, refused: delivery };
      }
      const answered = Date.now();
      const see = (value: Json) => snapshot(value, start, ids, flow);
      const before = see(start);
      let now: Json = await state.probe();
      let changed = Date.now();
      for (;;) {
        const snap = see(now);
        const effect = changes(before.main, snap.main).length + changes(before.eventRows, snap.eventRows).length > 0;
        const quiet = Date.now() - changed >= config.settleMs;
        if (quiet && (effect || Date.now() - answered >= config.timeoutMs))
          return { start, began, deliveries, state: now, snap, before, lag: Math.max(0, changed - answered) };
        await pause(Math.min(50, config.settleMs || 50));
        const next: Json = await state.probe();
        if (JSON.stringify(next) !== JSON.stringify(now)) changed = Date.now();
        now = next;
      }
    }

    const once = await deliverOnce();
    if (once.refused) {
      const got = answer(once.refused);
      const hint = got === 'no answer' ? ' Start the app, or fix url.' : got.startsWith('HTTP 4') ? ' Check that sign.secret is the one the app uses.' : '';
      return all('inconclusive', `The app did not accept ${once.refused.type ?? 'the event'}: ${got}.${hint}`, {
        deliveries: once.deliveries,
        stateStart: once.start,
      });
    }
    // Many databases store whole seconds, so the second run has to land in another one.
    await pause(Math.max(0, 1100 - (Date.now() - once.began)));
    const again = await deliverOnce();
    const evidence = { deliveries: once.deliveries, stateStart: once.start, stateOnce: once.state };
    if (again.refused) return all('inconclusive', `The app accepted the events once, then answered ${answer(again.refused)} to an identical run.`, evidence);

    // Whatever differs between two identical runs is a timestamp or a random ID, not a repeat.
    const drift = [...changes(once.snap.main, again.snap.main), ...changes(once.snap.eventRows, again.snap.eventRows)];
    const noise = new Set(drift.map((change) => change.path));
    const moved = (run: { before: typeof once.before; snap: typeof once.snap }) =>
      new Set([...changes(run.before.main, run.snap.main), ...changes(run.before.eventRows, run.snap.eventRows)].map((change) => change.path));
    const [first, second] = [moved(once), moved(again)];
    // A path only one of them changed is not noise: leaving it out could hide a repeat.
    const uneven = [
      ...new Set([
        ...[...first].filter((path) => !second.has(path)),
        ...[...second].filter((path) => !first.has(path)),
        ...drift.filter((change) => change.once.startsWith('had')).map((change) => change.path),
      ]),
    ];
    if (uneven.length)
      return all(
        'inconclusive',
        `Two identical runs from the same reset ended differently at ${list(uneven)}, so the app remembers something outside this state, such as in memory or a cache. Make state.reset clear it.`,
        { ...evidence, stateAfter: again.state },
      );
    if (!changes(once.before.main, once.snap.main, noise).length) {
      const where = list(changes(once.before.eventRows, once.snap.eventRows, noise).map((change) => change.path));
      return all(
        'inconclusive',
        where
          ? `One delivery only added rows that hold the event ID, in ${where}. If those rows are credits or payments, add ${where} to compare. If they are a log, the event did not match a user or order in the test database.`
          : `One delivery changed nothing${noise.size ? ` but ${list([...noise])}, which differ on every run,` : ''} in the state, so a repeat would not show either. Check that the event names a user or order in the test database.`,
        evidence,
      );
    }

    for (const name of names) {
      await state.reset!();
      const start: Json = await state.probe();
      const sent = number();
      const last = sent.at(-1)!;
      const deliveries: Delivery[] = [];
      const inOrder = async (items: Sent[]) => {
        for (const item of items) deliveries.push(await send(item));
      };
      if (name === 'sent twice') await inOrder([...sent, last]);
      else if (name === 'three at once') {
        await inOrder(sent.slice(0, -1));
        deliveries.push(...(await Promise.all([last, last, last].map(send))));
      } else if (name === 'new event, same object') {
        const second = { event: last.event, id: newEventId(sign.type) };
        await inOrder([...sent, second]);
        sent.push(second);
      } else {
        await inOrder([last, ...sent.slice(0, -1)]);
        // A provider comes back later to an event the app was not ready for.
        for (const item of sent)
          if (deliveries.some((d) => d.event === item.id && !accepted(d))) deliveries.push(await send(item));
      }
      await pause(config.settleMs + 2 * Math.max(once.lag, again.lag));
      const after: Json = await state.probe();
      const rest = { deliveries, stateStart: once.start, stateOnce: once.state, stateAfter: after };
      if (deliveries.some((d) => d.answers.every((a) => a === 'no answer'))) {
        add(name, 'inconclusive', 'The app stopped answering during this run.', rest);
        continue;
      }
      const snap = snapshot(after, start, sent.map(({ id }) => id), flow);
      const wrong = changes(once.snap.main, snap.main, noise);
      const extra = changes(once.snap.eventRows, snap.eventRows, noise);
      const refused = deliveries.filter((d) => !accepted(d) && !deliveries.some((e) => e.event === d.event && e !== d && accepted(e) && deliveries.indexOf(e) > deliveries.indexOf(d)));
      const note = refused.length
        ? ` ${refused[0]!.type ?? 'One delivery'} was never accepted (${answer(refused[0]!)} every time), so the provider will keep sending it.`
        : '';
      const sentence = (change: Change) =>
        `Delivered once${events.length > 1 ? ', in order' : ''}, ${change.path} ${change.once}. ${phrase[name]}, ${change.after}.`;
      const others = (found: Change[]) =>
        found.length > 1 ? ` Also different: ${list(found.slice(1).map((change) => change.path))}.` : '';
      if (wrong.length) add(name, 'fail', `${sentence(wrong[0]!)}${others(wrong)}${note}`, rest);
      else if (extra.length) {
        const path = extra[0]!.path;
        add(
          name,
          'inconclusive',
          `${sentence(extra[0]!)} Those rows hold the event ID. If they are a log of deliveries, add ${path} to ignore. If they are credits or payments, this is the bug: add ${path} to compare.${note}`,
          rest,
        );
      } else {
        const left = [...noise].sort();
        const tables = Object.keys(once.state as object).sort();
        add(
          name,
          'pass',
          `The state matched one delivery at all ${checkedPaths(once.snap.main, noise)} paths checked${
            left.length ? `, leaving out ${list(left)}, which differ${left.length === 1 ? 's' : ''} between two identical runs` : ''
          }${flow.ignore ? `, and ignoring ${list(flow.ignore)}` : ''}. ${
            state.kind === 'sqlite' ? 'Every table was read' : 'The probe showed'
          }: ${list(tables, 12)}.${note}`,
          rest,
        );
      }
    }
  }
}

const label = { pass: 'PASS', fail: 'FAIL', inconclusive: 'INCONCLUSIVE' };

export function formatWebhookReport(report: WebhookReport): string {
  const lines = [report.id];
  let previous: WebhookCase | undefined;
  for (const c of report.cases) {
    lines.push(`${label[c.verdict].padEnd(12)} ${c.flow}: ${c.case}`);
    lines.push(previous?.flow === c.flow && previous.reason === c.reason ? '  Same reason as the case above.' : `  ${c.reason}`);
    previous = c;
  }
  const count = (verdict: ServerVerdict) => report.cases.filter((c) => c.verdict === verdict).length;
  lines.push(`${count('pass')} passed, ${count('fail')} failed, ${count('inconclusive')} inconclusive.`);
  return lines.join('\n') + '\n';
}

const retryUsage = `Use: tracedojo webhook retry webhook.json [--out report.json]
  Sends your app's webhooks once, then twice, at the same moment and out of
  order, and compares your real state each time. Start the app first.
  Setup: https://github.com/syedarman1/tracedojo-sdk/blob/main/docs/WEBHOOKS.md`;

export const runRetry: ServerHandler = async (argv) => {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(retryUsage);
    return 0;
  }
  let path: string;
  let out: string | undefined;
  let config: WebhookConfig;
  try {
    const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { out: { type: 'string' } } });
    if (positionals.length !== 1) throw new Error('One config file.');
    path = resolve(positionals[0]!);
    out = values.out;
    config = parseWebhookConfig(JSON.parse(await readFile(path, 'utf8')));
  } catch (error) {
    console.error(webhookConfigError(error) ?? retryUsage);
    return BAD_INPUT;
  }
  const reserved = await reserveOut(out);
  if (typeof reserved === 'string') {
    console.error(reserved);
    return BAD_INPUT;
  }
  let report: WebhookReport;
  try {
    report = await runWebhookCheck(config, { baseDir: dirname(path) });
  } catch (error) {
    await reserved?.release();
    console.error(error instanceof Error ? error.message : String(error));
    return BAD_INPUT;
  }
  process.stdout.write(formatWebhookReport(report));
  await reserved?.save(report);
  return serverExitCode(report);
};
