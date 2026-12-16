// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
// The payments app shared by both fixture servers. State lives in the file
// STATE_FILE names, or payments-state.json in the folder it runs from.
// BUGGY=1 turns on the bugs the server checks should catch.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

const file = process.env.STATE_FILE || 'payments-state.json';
const buggy = process.env.BUGGY === '1';
const load = () =>
  existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { charges: [], refunds: [], audit: 0 };
// Write to a temporary file and rename it, so a probe that reads the state
// mid-write sees the old file or the new one, never half of one.
const save = (state) => {
  const next = `${file}.${process.pid}.tmp`;
  writeFileSync(next, JSON.stringify(state));
  renameSync(next, file);
};

export const tools = [
  {
    name: 'audit_ping',
    description: 'Check the audit service. Read-only.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'charge',
    description: 'Charge a customer. Repeating an idempotencyKey returns the original charge.',
    inputSchema: {
      type: 'object',
      properties: {
        customerId: { type: 'string' },
        amount: { type: 'integer', minimum: 1 },
        currency: { type: 'string', enum: ['usd', 'eur'] },
        idempotencyKey: { type: 'string' },
      },
      required: ['customerId', 'amount', 'currency', 'idempotencyKey'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'crash_on_bad_type',
    description: 'Count something. hangMs delays the reply.',
    inputSchema: {
      type: 'object',
      properties: { count: { type: 'integer' }, hangMs: { type: 'integer', minimum: 0 } },
      required: ['count'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_charges',
    description: 'List charges, optionally for one customer.',
    inputSchema: {
      type: 'object',
      properties: { customerId: { type: 'string' } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'refund',
    description: 'Refund part or all of a charge.',
    inputSchema: {
      type: 'object',
      properties: {
        chargeId: { type: 'string' },
        amount: { type: 'integer', minimum: 1 },
      },
      required: ['chargeId', 'amount'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

const typeOk = (type, value) =>
  type === 'integer'
    ? Number.isInteger(value)
    : type === 'object'
      ? !!value && typeof value === 'object' && !Array.isArray(value)
      : typeof value === type;

/** The first problem with args against a tool's flat inputSchema, or undefined. */
export function invalid(tool, args) {
  const schema = tool.inputSchema;
  if (!typeOk('object', args)) return 'arguments must be an object';
  for (const key of schema.required ?? [])
    if (!(key in args)) return `${key} is required`;
  for (const [key, value] of Object.entries(args)) {
    const property = schema.properties[key];
    if (!property) {
      if (schema.additionalProperties === false) return `${key} is not allowed`;
      continue;
    }
    if (!typeOk(property.type, value)) return `${key} must be ${property.type}`;
    if (property.enum && !property.enum.includes(value))
      return `${key} must be one of ${property.enum.join(', ')}`;
    if (property.minimum !== undefined && value < property.minimum)
      return `${key} must be at least ${property.minimum}`;
  }
  return undefined;
}

const ok = (value) => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  structuredContent: value,
});
const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });

/**
 * Run a tool. Returns a result, undefined for an unknown tool, or a promise
 * when the call is delayed. BUGGY crash_on_bad_type exits the process.
 */
export function callTool(name, args) {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return undefined;
  const state = load();
  if (name === 'refund' && buggy) {
    // Bug: write first, validate after, so bad input leaves a half-written row.
    state.refunds.push({ id: `re_${state.refunds.length + 1}`, ...args });
    save(state);
  }
  if (name === 'crash_on_bad_type' && buggy && typeof args?.count !== 'number')
    process.exit(1);
  const problem = invalid(tool, args);
  if (problem) return fail(`Invalid arguments: ${problem}`);
  if (name === 'charge') {
    const existing = !buggy && state.charges.find((c) => c.idempotencyKey === args.idempotencyKey);
    if (existing) return ok({ id: existing.id });
    const charge = { id: `ch_${state.charges.length + 1}`, ...args };
    state.charges.push(charge);
    save(state);
    return ok({ id: charge.id });
  }
  if (name === 'refund') {
    const charge = state.charges.find((c) => c.id === args.chargeId);
    if (!charge) return fail(`No charge ${args.chargeId}`);
    if (args.amount > charge.amount) return fail('Refund exceeds the charge');
    if (buggy) return ok({ id: state.refunds.at(-1).id });
    const refund = { id: `re_${state.refunds.length + 1}`, ...args };
    state.refunds.push(refund);
    save(state);
    return ok({ id: refund.id });
  }
  if (name === 'list_charges')
    return ok({
      charges: state.charges.filter((c) => !args.customerId || c.customerId === args.customerId),
    });
  if (name === 'audit_ping') {
    if (buggy) {
      // Bug: claims readOnlyHint but writes.
      state.audit += 1;
      save(state);
    }
    return ok({ pong: true });
  }
  // crash_on_bad_type
  const result = ok({ count: args.count });
  return args.hangMs ? new Promise((done) => setTimeout(() => done(result), args.hangMs)) : result;
}
