# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Syed Arman
import json
import os
import re
import signal
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

import pytest

from tracedojo.model import (
    decide_turn,
    load_model_script,
    parse_model_script,
    script_sha256,
    start_scripted_model,
)

FIXTURES = Path(__file__).parent / "parity" / "fixtures" / "model-script"
SCRIPT = {
    "schemaVersion": "model-script/1",
    "steps": [
        {"id": "find", "tool": "search_flights", "args": {"from": "ZRH"}},
        {"id": "cancel", "tool": "cancel_ticket", "args": {"ticket_no": "${steps.find.result.data.id}"}},
    ],
    "reply": {
        "completed": "Done. Cancelled ${steps.cancel.result.data.status}.",
        "blocked": "I could not finish: ${error}.",
    },
}
TOOLS = [
    {"type": "function", "function": {"name": "search_flights", "parameters": {"type": "object"}}},
    {"type": "function", "function": {"name": "cancel_ticket", "parameters": {"type": "object"}}},
]


@pytest.mark.parametrize("path", sorted(FIXTURES.glob("*.json")), ids=lambda p: p.stem)
def test_shared_parity_fixture(path):
    fixture = json.loads(path.read_text("utf-8"))
    if fixture.get("invalid"):
        with pytest.raises(ValueError):
            parse_model_script(fixture["script"])
        return
    script = parse_model_script(fixture["script"])
    assert script_sha256(script) == fixture["sha256"]
    assert decide_turn(script, fixture["offeredTools"], fixture["history"]) == fixture["expected"]


def test_there_are_enough_fixtures():
    assert len(list(FIXTURES.glob("*.json"))) >= 20


@pytest.fixture
def model():
    server = start_scripted_model(parse_model_script(SCRIPT))
    yield server
    server.close()


@pytest.mark.parametrize("stream", [False, True])
def test_openai_chat_round_trip(model, stream):
    openai = pytest.importorskip("openai")
    client = openai.OpenAI(base_url=f"{model.url}/v1", api_key="placeholder")
    messages = [{"role": "user", "content": "Cancel my ZRH ticket."}]
    results = [json.dumps({"ok": True, "data": {"id": "t1"}}), json.dumps({"ok": True, "data": {"status": "cancelled"}})]
    for expected_name, result in zip(["search_flights", "cancel_ticket"], results):
        if stream:
            with client.chat.completions.stream(model="any", messages=messages, tools=TOOLS) as events:
                message = events.get_final_completion().choices[0].message
        else:
            message = client.chat.completions.create(model="any", messages=messages, tools=TOOLS).choices[0].message
        call = message.tool_calls[0]
        assert call.function.name == expected_name
        messages.append(message.model_dump(exclude_none=True))
        messages.append({"role": "tool", "tool_call_id": call.id, "content": result})
    final = client.chat.completions.create(model="any", messages=messages, tools=TOOLS)
    assert final.choices[0].message.content == "Done. Cancelled cancelled."
    assert model.requests() == 3


@pytest.mark.parametrize("stream", [False, True])
def test_openai_responses_round_trip(model, stream):
    openai = pytest.importorskip("openai")
    client = openai.OpenAI(base_url=f"{model.url}/v1", api_key="placeholder")
    tools = [{"type": "function", "name": t["function"]["name"], "parameters": {"type": "object"}} for t in TOOLS]
    items = [{"role": "user", "content": "Cancel my ZRH ticket."}]
    if stream:
        with client.responses.stream(model="any", input=items, tools=tools) as events:
            response = events.get_final_response()
    else:
        response = client.responses.create(model="any", input=items, tools=tools)
    call = response.output[0]
    assert call.type == "function_call" and call.name == "search_flights"
    assert json.loads(call.arguments) == {"from": "ZRH"}
    items += [
        {"type": "function_call", "call_id": call.call_id, "name": call.name, "arguments": call.arguments},
        {"type": "function_call_output", "call_id": call.call_id, "output": json.dumps({"ok": True, "data": {"id": "t7"}})},
    ]
    second = client.responses.create(model="any", input=items, tools=tools)
    assert json.loads(second.output[0].arguments) == {"ticket_no": "t7"}


def test_langchain_chat_openai_with_bound_tool(model):
    pytest.importorskip("langchain_openai")
    from langchain_core.messages import HumanMessage, ToolMessage
    from langchain_core.tools import tool
    from langchain_openai import ChatOpenAI

    @tool
    def search_flights(origin: str) -> str:
        """Search flights."""
        return ""

    @tool
    def cancel_ticket(ticket_no: str) -> str:
        """Cancel a ticket."""
        return ""

    llm = ChatOpenAI(model="any", base_url=f"{model.url}/v1", api_key="placeholder").bind_tools(
        [search_flights, cancel_ticket]
    )
    messages = [HumanMessage("Cancel my ZRH ticket.")]
    first = llm.invoke(messages)
    assert first.tool_calls[0]["name"] == "search_flights"
    messages += [first, ToolMessage(json.dumps({"ok": True, "data": {"id": "t1"}}), tool_call_id=first.tool_calls[0]["id"])]
    second = llm.invoke(messages)
    assert second.tool_calls[0]["args"] == {"ticket_no": "t1"}


def _post(url, body, raw=None):
    request = urllib.request.Request(
        url,
        data=raw if raw is not None else json.dumps(body).encode(),
        headers={"content-type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request) as response:
            return response.status, response.headers.get("content-type"), response.read().decode()
    except urllib.error.HTTPError as error:
        return error.code, error.headers.get("content-type"), error.read().decode()


def test_anthropic_messages_raw_http(model):
    tools = [{"name": "search_flights", "input_schema": {"type": "object"}}, {"name": "cancel_ticket", "input_schema": {"type": "object"}}]
    status, _, body = _post(f"{model.url}/v1/messages", {"model": "claude", "max_tokens": 10, "tools": tools, "messages": [{"role": "user", "content": "go"}]})
    message = json.loads(body)
    assert status == 200 and message["stop_reason"] == "tool_use"
    use = message["content"][0]
    assert use["type"] == "tool_use" and use["name"] == "search_flights" and use["input"] == {"from": "ZRH"}
    history = [
        {"role": "user", "content": "go"},
        {"role": "assistant", "content": [use]},
        {"role": "user", "content": [{"type": "tool_result", "tool_use_id": use["id"], "is_error": True, "content": [{"type": "text", "text": "Something broke"}]}]},
    ]
    status, ctype, body = _post(f"{model.url}/v1/messages", {"model": "claude", "max_tokens": 10, "stream": True, "tools": tools, "messages": history})
    assert ctype.startswith("text/event-stream")
    events = re.findall(r"^event: (\S+)", body, re.MULTILINE)
    assert events[0] == "message_start" and events[-1] == "message_stop"
    assert "I could not finish: ERROR: Something broke." in body


def test_unknown_path_and_bad_json(model):
    assert _post(f"{model.url}/v1/embeddings", {})[0] == 404
    status, _, body = _post(f"{model.url}/v1/messages", None, raw=b"{nope")
    assert status == 400 and json.loads(body)["type"] == "error"
    assert model.requests() == 0


def test_load_model_script_errors_name_the_file(tmp_path):
    with pytest.raises(ValueError, match="nope.json"):
        load_model_script(str(tmp_path / "nope.json"))
    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps({**SCRIPT, "retries": 9}))
    with pytest.raises(ValueError, match=r"bad\.json.*retries"):
        load_model_script(str(bad))


def test_model_stub_prints_both_urls_and_stops_on_sigterm(tmp_path):
    path = tmp_path / "model-script.json"
    path.write_text(json.dumps(SCRIPT))
    process = subprocess.Popen(
        [sys.executable, "-m", "tracedojo", "model-stub", "--script", str(path)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env={**os.environ, "PYTHONPATH": str(Path(__file__).parents[1] / "src")},
    )
    first = process.stdout.readline().strip()
    second = process.stdout.readline().strip()
    assert re.fullmatch(r"OPENAI_BASE_URL=http://127\.0\.0\.1:\d+/v1", first)
    assert second == "ANTHROPIC_BASE_URL=" + first.split("=", 1)[1][: -len("/v1")]
    assert _post(f"{first.split('=', 1)[1]}/chat/completions", {"messages": [], "tools": TOOLS})[0] == 200
    process.send_signal(signal.SIGTERM)
    assert process.wait(10) == 0


def test_model_stub_missing_script_exits_2(tmp_path):
    from tracedojo.cli import main

    assert main(["model-stub", "--script", str(tmp_path / "x.json")]) == 2
    assert main(["model-stub"]) == 2
