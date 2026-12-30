// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { describeIssues } from '../issues.js';
import { boundedJson } from '../schema.js';
import { name, pointers, stateSchema } from '../server/config.js';

const secret = z.string().min(1).max(4000);
const eventSchema = z
  .strictObject({
    /** The event as the provider sends it. */
    body: z.record(z.string(), z.json()).optional(),
    /** Or a JSON file that holds it, read from the config file's folder. */
    file: z.string().min(1).max(4000).optional(),
    /** Extra request headers, such as x-github-event. ${VAR} is read from the environment. */
    headers: z.record(z.string().regex(/^[A-Za-z0-9-]{1,100}$/), z.string().max(4000)).optional(),
  })
  .refine((event) => !event.body !== !event.file, { message: 'Give either body or file.' });

type Body = Record<string, z.infer<ReturnType<typeof z.json>>>;

/** What is wrong with an event body, or undefined. */
function eventProblem(body: Body, sign: string): string | undefined {
  if (sign !== 'stripe') return undefined;
  if (typeof body.id !== 'string') return 'A Stripe event needs its id, such as "evt_1".';
  if (body.livemode === true) return 'This is a live-mode event. Use one from test mode.';
  return undefined;
}

const isLocal = (url: string) => {
  const host = new URL(url).hostname;
  return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host);
};

export const webhookConfigSchema = z
  .strictObject({
    schemaVersion: z.literal('webhook/1'),
    id: name,
    /** The running app's webhook endpoint. */
    url: z.url({ protocol: /^https?$/ }),
    /** Send to a host other than this machine. Only for a test deployment. */
    allowRemote: z.boolean().default(false),
    /** How deliveries are signed. The secret is the app's test secret, best given as ${VAR}. */
    sign: z.discriminatedUnion('type', [
      z.strictObject({ type: z.enum(['stripe', 'github', 'shopify', 'standard-webhooks']), secret }),
      z.strictObject({ type: z.literal('none') }),
    ]),
    state: stateSchema.refine((state) => !!state.sqlite || !!state.reset, {
      message: 'Every run starts from the same state, so state.probe needs a state.reset command too.',
    }),
    /** How long one delivery, or the work it starts, may take. */
    timeoutMs: z.number().int().min(1).max(600_000).default(10_000),
    /** How long the state must stay the same before it is read. */
    settleMs: z.number().int().min(0).max(60_000).default(500),
    flows: z
      .array(
        z.strictObject({
          name: z.string().min(1).max(100),
          /** Events in the order they happened. */
          events: z.array(eventSchema).min(1).max(10),
          /** Paths left out of the comparison. */
          ignore: pointers.optional(),
          /** Lists that must match even where their rows hold the event ID. */
          compare: pointers.optional(),
        }),
      )
      .min(1)
      .max(50),
  })
  .superRefine((config, context) => {
    if (!config.allowRemote && !isLocal(config.url))
      context.addIssue({
        code: 'custom',
        path: ['url'],
        message: 'This is not an address on this machine. For a test deployment, never production, set "allowRemote": true.',
      });
    config.flows.forEach((flow, i) =>
      flow.events.forEach((event, j) => {
        const message = event.body && eventProblem(event.body, config.sign.type);
        if (message) context.addIssue({ code: 'custom', path: ['flows', i, 'events', j, 'body'], message });
      }),
    );
  });
export type WebhookConfig = z.infer<typeof webhookConfigSchema>;

export function parseWebhookConfig(input: unknown): WebhookConfig {
  boundedJson(input, 1_000_000);
  return webhookConfigSchema.parse(input);
}

export interface LoadedEvent {
  body: Body;
  headers: Record<string, string>;
}

/** An event's body, read from its file when it names one. */
export async function loadEvent(
  event: WebhookConfig['flows'][number]['events'][number],
  sign: string,
  baseDir: string,
): Promise<LoadedEvent> {
  const headers = event.headers ?? {};
  if (event.body) return { body: event.body, headers };
  let body: unknown;
  try {
    body = JSON.parse(await readFile(resolve(baseDir, event.file!), 'utf8'));
  } catch (error) {
    throw new Error(
      `Event file ${event.file} ${(error as NodeJS.ErrnoException).code === 'ENOENT' ? 'was not found' : 'is not valid JSON'}.`,
    );
  }
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new Error(`Event file ${event.file} must hold one JSON object.`);
  boundedJson(body, 1_000_000);
  const problem = eventProblem(body as Body, sign);
  if (problem) throw new Error(`Event file ${event.file}: ${problem}`);
  return { body: body as Body, headers };
}

/** What went wrong reading a config, for the terminal. Never the values in it. */
export function webhookConfigError(error: unknown): string | undefined {
  if (error instanceof z.ZodError) return `Invalid webhook config: ${describeIssues(error).join('; ')}.`;
  if (error instanceof SyntaxError) return 'The webhook config is not valid JSON.';
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'The webhook config file was not found.';
  return undefined;
}
