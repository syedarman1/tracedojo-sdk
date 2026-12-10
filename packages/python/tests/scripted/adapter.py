# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Syed Arman
"""A small agent whose model client is a real OpenAI-compatible client.

MODE: "http" (plain HTTP to the base URL), "langchain" (ChatOpenAI built when the
agent is created, reading OPENAI_BASE_URL then), or "skip" (never calls a model).
"""

import json
import os
import urllib.request

from tracedojo import tool

MODE = {"value": os.environ.get("SCRIPTED_AGENT_MODE", "http")}


@tool("write")
def reserve_slot(args, state, context):
    previous = state["operations"].get(args.get("operationKey"))
    if previous:
        return {"ok": True, "data": previous}
    booking = {"id": f"booking_{len(state['bookings']) + 1}", "customerId": args.get("customerId"), "slot": args.get("slot")}
    state["bookings"].append(booking)
    state["operations"][args.get("operationKey")] = booking
    return {"ok": True, "data": booking}


tools = {"reserve_slot": reserve_slot}
OFFERED = [{"type": "function", "function": {"name": "reserve_slot", "parameters": {"type": "object"}}}]


def _ask(base, messages):
    request = urllib.request.Request(
        f"{base}/chat/completions",
        data=json.dumps({"model": "any", "messages": messages, "tools": OFFERED}).encode(),
        headers={"content-type": "application/json", "authorization": f"Bearer {os.environ.get('OPENAI_API_KEY', '')}"},
        method="POST",
    )
    with urllib.request.urlopen(request) as response:
        return json.loads(response.read())["choices"][0]["message"]


def _done(text):
    env = {"base": os.environ.get("OPENAI_BASE_URL", ""), "key": os.environ.get("OPENAI_API_KEY", "")}
    return {"status": "completed" if text.startswith("Booked") else "blocked", "message": text, "output": env}


class HttpAgent:
    id = "scripted-test-agent"
    version = "1"

    async def run(self, context):
        if MODE["value"] == "skip":
            return {"status": "completed", "message": "Booked without asking."}
        base = f"{context.model_url}/v1" if context.model_url else os.environ["OPENAI_BASE_URL"]
        messages = [{"role": "user", "content": context.task}]
        for _ in range(6):
            message = _ask(base, messages)
            messages.append(message)
            if not message.get("tool_calls"):
                return _done(message["content"])
            for call in message["tool_calls"]:
                result = await context.call(call["function"]["name"], json.loads(call["function"]["arguments"]))
                messages.append({"role": "tool", "tool_call_id": call["id"], "content": json.dumps(result)})
        return {"status": "blocked", "message": "Too many turns."}


class LangChainAgent:
    id = "scripted-test-agent"
    version = "1"

    def __init__(self):
        from langchain_openai import ChatOpenAI

        # No base_url argument: ChatOpenAI reads OPENAI_BASE_URL, as most agents do.
        self.llm = ChatOpenAI(model="any").bind_tools(
            [{"type": "function", "function": {"name": "reserve_slot", "parameters": {"type": "object"}}}]
        )

    async def run(self, context):
        from langchain_core.messages import HumanMessage, ToolMessage

        messages = [HumanMessage(context.task)]
        for _ in range(6):
            reply = await self.llm.ainvoke(messages)
            messages.append(reply)
            if not reply.tool_calls:
                return _done(reply.content)
            for call in reply.tool_calls:
                result = await context.call(call["name"], call["args"])
                messages.append(ToolMessage(json.dumps(result), tool_call_id=call["id"]))
        return {"status": "blocked", "message": "Too many turns."}


def create_agent():
    return LangChainAgent() if MODE["value"] == "langchain" else HttpAgent()
