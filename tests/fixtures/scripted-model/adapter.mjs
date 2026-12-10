// A tiny OpenAI-chat agent driven entirely over HTTP, so it works with any base URL.
export const tools = {
  reserve_slot: {
    kind: 'write',
    execute(args, state) {
      const previous = state.operations[args.operationKey];
      if (previous) return { ok: true, data: previous };
      const booking = { id: `booking_${state.bookings.length + 1}`, customerId: args.customerId, slot: args.slot };
      state.bookings.push(booking);
      state.operations[args.operationKey] = booking;
      return { ok: true, data: booking };
    },
  },
};

export const mode = { skipModel: process.env.TRACEDOJO_TEST_SKIP_MODEL === '1' };

export function createAgent() {
  return {
    id: 'scripted-test-agent',
    version: '1',
    async run(context) {
      if (mode.skipModel) return { status: 'completed', message: 'Booked without asking.' };
      const base = context.modelUrl ? `${context.modelUrl}/v1` : process.env.OPENAI_BASE_URL;
      const messages = [{ role: 'user', content: context.task }];
      const offered = [{ type: 'function', function: { name: 'reserve_slot', parameters: { type: 'object' } } }];
      for (let turn = 0; turn < 6; turn++) {
        const response = await fetch(`${base}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.OPENAI_API_KEY ?? ''}` },
          body: JSON.stringify({ model: 'any', messages, tools: offered }),
        });
        const message = (await response.json()).choices[0].message;
        messages.push(message);
        if (!message.tool_calls)
          return {
            status: message.content.startsWith('Booked') ? 'completed' : 'blocked',
            message: message.content,
            output: { base: process.env.OPENAI_BASE_URL ?? '', key: process.env.OPENAI_API_KEY ?? '' },
          };
        for (const call of message.tool_calls) {
          const result = await context.call(call.function.name, JSON.parse(call.function.arguments));
          messages.push({ role: 'tool', tool_call_id: call.id, content: typeof result === 'string' ? result : JSON.stringify(result) });
        }
      }
      return { status: 'blocked', message: 'Too many turns.' };
    },
  };
}
