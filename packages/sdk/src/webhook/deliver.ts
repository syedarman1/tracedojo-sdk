// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { expandRecord } from '../proxy/config.js';
import type { LoadedEvent, WebhookConfig } from './config.js';

export type Answer = number | 'no answer' | 'timed out';

/** One event sent until the app accepted it, or the tries ran out. */
export interface Delivery {
  event: string;
  type?: string;
  answers: Answer[];
}

export type Sign = { type: WebhookConfig['sign']['type']; secret: string };

export const accepted = (delivery: Delivery) => {
  const last = delivery.answers.at(-1);
  return typeof last === 'number' && last >= 200 && last < 300;
};

/** A new event ID in the provider's shape. */
export const newEventId = (type: Sign['type']) =>
  type === 'stripe' ? `evt_${randomBytes(12).toString('hex')}` : type === 'standard-webhooks' ? `msg_${randomBytes(12).toString('hex')}` : randomUUID();

/** The signature and ID headers each provider sends. */
export function signedHeaders(sign: Sign, id: string, body: string): Record<string, string> {
  const hmac = (text: string, encoding: 'hex' | 'base64', key: string | Buffer = sign.secret) =>
    createHmac('sha256', key).update(text).digest(encoding);
  const seconds = Math.floor(Date.now() / 1000);
  switch (sign.type) {
    case 'stripe':
      return { 'stripe-signature': `t=${seconds},v1=${hmac(`${seconds}.${body}`, 'hex')}` };
    case 'github':
      return { 'x-github-delivery': id, 'x-hub-signature-256': `sha256=${hmac(body, 'hex')}` };
    case 'shopify':
      return { 'x-shopify-webhook-id': id, 'x-shopify-hmac-sha256': hmac(body, 'base64') };
    case 'standard-webhooks': {
      const key = Buffer.from(sign.secret.replace(/^whsec_/, ''), 'base64');
      return {
        'webhook-id': id,
        'webhook-timestamp': String(seconds),
        'webhook-signature': `v1,${hmac(`${id}.${seconds}.${body}`, 'base64', key)}`,
      };
    }
    case 'none':
      return {};
  }
}

/** Waits between tries. Providers wait longer; the order of events is what matters. */
const waits = [150, 300, 600];

/** Send one event, again after any answer but a 2xx, as providers do. */
export async function deliver(
  config: Pick<WebhookConfig, 'url' | 'timeoutMs'>,
  sign: Sign,
  event: LoadedEvent,
  id: string,
): Promise<Delivery> {
  // Stripe's ID is in the body. The others send theirs in a header.
  const body = JSON.stringify(sign.type === 'stripe' ? { ...event.body, id } : event.body);
  const delivery: Delivery = {
    event: id,
    ...(typeof event.body.type === 'string' ? { type: event.body.type } : {}),
    answers: [],
  };
  for (let attempt = 0; ; attempt++) {
    delivery.answers.push(await send(body));
    if (accepted(delivery) || attempt >= waits.length) return delivery;
    await pause(waits[attempt]);
  }

  async function send(body: string): Promise<Answer> {
    try {
      const response = await fetch(config.url, {
        method: 'POST',
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(config.timeoutMs),
        headers: { 'content-type': 'application/json', ...expandRecord(event.headers), ...signedHeaders(sign, id, body) },
      });
      await response.body?.cancel();
      return response.status;
    } catch (error) {
      return (error as Error).name === 'TimeoutError' ? 'timed out' : 'no answer';
    }
  }
}
