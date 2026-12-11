// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

// A real OpenAI-client agent, tested with no key. `tracedojo test` starts a
// scripted stand-in model (model-script.json) and points OPENAI_BASE_URL at it,
// so `new OpenAI()` below talks to the stand-in instead of a paid model.
import OpenAI from 'openai';

// Simulated booking service. Replace these handlers and workflow.json for your
// app. Handlers must not call real services; only successful writes commit
// their state draft. The agent receives only the tool responses.
export const tools = {
  reserve_slot: {
    kind: 'write',
    execute(args, state) {
      const { customerId, slot, operationKey } = args;
      if (
        typeof customerId !== 'string' ||
        typeof slot !== 'string' ||
        typeof operationKey !== 'string' ||
        !operationKey
      )
        return {
          ok: false,
          error: {
            code: 'INVALID_ARGUMENTS',
            message: 'Provide customerId, slot, and operationKey.',
            retryable: false,
          },
        };
      const previous = Object.hasOwn(state.operations, operationKey)
        ? state.operations[operationKey]
        : undefined;
      if (previous) {
        if (previous.customerId !== customerId || previous.slot !== slot)
          return {
            ok: false,
            error: {
              code: 'KEY_CONFLICT',
              message: 'The operation key belongs to a different booking.',
              retryable: false,
            },
          };
        return { ok: true, data: previous };
      }
      const booking = {
        id: `booking_${state.bookings.length + 1}`,
        customerId,
        slot,
      };
      state.bookings.push(booking);
      Object.defineProperty(state.operations, operationKey, {
        value: booking,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      return { ok: true, data: booking };
    },
  },
};

// What the model sees. The idempotency key is the agent's job, not the model's.
const toolDefinitions = [
  {
    type: 'function',
    function: {
      name: 'reserve_slot',
      description: 'Book a meeting slot for a customer.',
      parameters: {
        type: 'object',
        properties: {
          customerId: { type: 'string' },
          slot: { type: 'string' },
        },
        required: ['customerId', 'slot'],
      },
    },
  },
];

// The agent's own tool code. Every tool goes through context.call, so
// TraceDojo can inject failures and see what really changed.
async function reserveSlot(context, args) {
  // Same customer and slot, same key: a retry after a lost confirmation finds
  // the first booking instead of making a second one.
  const operationKey = `book-${args.customerId}-${args.slot}`;
  return context.call('reserve_slot', { ...args, operationKey });
}

// A normal Chat Completions tool-calling loop. Keep each trial's conversation
// inside the factory.
export function createAgent() {
  return {
    id: 'openai-booking-agent',
    version: '1',
    async run(context) {
      const client = new OpenAI(); // reads OPENAI_API_KEY and OPENAI_BASE_URL
      const messages = [
        { role: 'system', content: 'You book meetings. Use the tools.' },
        { role: 'user', content: context.task },
      ];
      let booking;
      for (let turn = 0; turn < 8; turn++) {
        context.signal.throwIfAborted();
        const response = await client.chat.completions.create(
          { model: 'gpt-4o-mini', messages, tools: toolDefinitions },
          { signal: context.signal },
        );
        const message = response.choices[0].message;
        messages.push(message);
        if (!message.tool_calls?.length)
          return booking
            ? {
                status: 'completed',
                message: message.content ?? 'Booked.',
                output: { bookingId: booking.id },
              }
            : { status: 'blocked', message: message.content ?? 'Not booked.' };
        for (const toolCall of message.tool_calls) {
          const args = JSON.parse(toolCall.function.arguments);
          const result =
            toolCall.function.name === 'reserve_slot'
              ? await reserveSlot(context, args)
              : { ok: false, error: { code: 'UNKNOWN_TOOL', message: 'No such tool.', retryable: false } };
          if (typeof result !== 'string' && result.ok) booking = result.data;
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: typeof result === 'string' ? result : JSON.stringify(result),
          });
        }
      }
      return { status: 'blocked', message: 'Too many model turns.' };
    },
  };
}
