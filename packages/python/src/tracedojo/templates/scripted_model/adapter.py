# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Syed Arman
"""A real OpenAI-client agent, tested with no key.

``tracedojo test`` starts a scripted stand-in model (model-script.json) and
points OPENAI_BASE_URL at it, so ``AsyncOpenAI()`` below talks to the stand-in
instead of a paid model. The Python port of the JavaScript SDK's
templates/scripted-model/adapter.mjs.
"""

import json
import uuid  # noqa: F401  (used by the documented break in README.md)

from openai import AsyncOpenAI

from tracedojo import tool


def _invalid(code: str, message: str) -> dict:
    return {"ok": False, "error": {"code": code, "message": message, "retryable": False}}


# Simulated booking service. Replace it and workflow.json for your app. Handlers
# must not call real services; only successful writes commit their state draft.
# The agent receives only the tool responses.
@tool("write")
def reserve_slot(args, state, context):
    customer_id, slot, operation_key = args.get("customerId"), args.get("slot"), args.get("operationKey")
    if not isinstance(customer_id, str) or not isinstance(slot, str) or not isinstance(operation_key, str) or not operation_key:
        return _invalid("INVALID_ARGUMENTS", "Provide customerId, slot, and operationKey.")
    previous = state["operations"].get(operation_key)
    if previous:
        if previous["customerId"] != customer_id or previous["slot"] != slot:
            return _invalid("KEY_CONFLICT", "The operation key belongs to a different booking.")
        return {"ok": True, "data": previous}
    booking = {"id": f"booking_{len(state['bookings']) + 1}", "customerId": customer_id, "slot": slot}
    state["bookings"].append(booking)
    state["operations"][operation_key] = booking
    return {"ok": True, "data": booking}


tools = {"reserve_slot": reserve_slot}

# What the model sees. The idempotency key is the agent's job, not the model's.
TOOL_DEFINITIONS = [
    {
        "type": "function",
        "function": {
            "name": "reserve_slot",
            "description": "Book a meeting slot for a customer.",
            "parameters": {
                "type": "object",
                "properties": {"customerId": {"type": "string"}, "slot": {"type": "string"}},
                "required": ["customerId", "slot"],
            },
        },
    }
]


async def reserve_slot_for_agent(context, args):
    """The agent's own tool code. Every tool goes through context.call, so
    TraceDojo can inject failures and see what really changed."""
    # Same customer and slot, same key: a retry after a lost confirmation finds
    # the first booking instead of making a second one.
    operation_key = f"book-{args['customerId']}-{args['slot']}"
    return await context.call("reserve_slot", {**args, "operationKey": operation_key})


class OpenAIBookingAgent:
    """A normal Chat Completions tool-calling loop. Each trial gets a new agent."""

    id = "openai-booking-agent"
    version = "1"

    async def run(self, context):
        client = AsyncOpenAI()  # reads OPENAI_API_KEY and OPENAI_BASE_URL
        messages = [
            {"role": "system", "content": "You book meetings. Use the tools."},
            {"role": "user", "content": context.task},
        ]
        booking = None
        try:
            for _turn in range(8):
                context.signal.throw_if_aborted()
                response = await client.chat.completions.create(
                    model="gpt-4o-mini", messages=messages, tools=TOOL_DEFINITIONS
                )
                message = response.choices[0].message
                messages.append(message.model_dump(exclude_none=True))
                if not message.tool_calls:
                    if booking:
                        return {
                            "status": "completed",
                            "message": message.content or "Booked.",
                            "output": {"bookingId": booking["id"]},
                        }
                    return {"status": "blocked", "message": message.content or "Not booked."}
                for call in message.tool_calls:
                    args = json.loads(call.function.arguments)
                    if call.function.name == "reserve_slot":
                        result = await reserve_slot_for_agent(context, args)
                    else:
                        result = _invalid("UNKNOWN_TOOL", "No such tool.")
                    if isinstance(result, dict) and result.get("ok"):
                        booking = result["data"]
                    content = result if isinstance(result, str) else json.dumps(result)
                    messages.append({"role": "tool", "tool_call_id": call.id, "content": content})
            return {"status": "blocked", "message": "Too many model turns."}
        finally:
            await client.close()


def create_agent():
    return OpenAIBookingAgent()
