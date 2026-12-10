# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Syed Arman
"""Port of the JS SDK's model/protocols.ts: OpenAI chat, OpenAI responses, Anthropic messages."""

from __future__ import annotations

import re
import time
from typing import Any

from .._json import dumps, loads

Response = dict  # {"status": int, "headers": dict[str, str], "body": str}


def protocol_for_path(method: str, path: str) -> str | None:
    if method != "POST":
        return None
    route = re.sub(r"^/v1(?=/)", "", path.split("?")[0].rstrip("/"))
    return {
        "/chat/completions": "openai-chat",
        "/responses": "openai-responses",
        "/messages": "anthropic-messages",
    }.get(route)


def _arr(value: Any) -> list:
    return value if isinstance(value, list) else []


def _str(value: Any) -> str:
    return value if isinstance(value, str) else ""


def _flatten(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = [
            part if isinstance(part, str)
            else part["text"] if isinstance(part, dict) and isinstance(part.get("text"), str)
            else ""
            for part in content
        ]
        return "\n".join(part for part in parts if part != "")
    if isinstance(content, dict) and isinstance(content.get("text"), str):
        return content["text"]
    return "" if content is None else dumps(content)


def _parse_args(raw: Any) -> Any:
    if not isinstance(raw, str):
        return {} if raw is None else raw
    try:
        return loads(raw)
    except ValueError:
        return raw


class _History:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []
        self._by_id: dict[str, dict[str, Any]] = {}

    def call(self, call_id: Any, name: str, args: Any) -> None:
        call = {"name": name, "args": args}
        self.calls.append(call)
        if isinstance(call_id, str):
            self._by_id[call_id] = call

    def result(self, call_id: Any, text: str, is_error: bool = False) -> None:
        call = (isinstance(call_id, str) and self._by_id.get(call_id)) or next(
            (c for c in self.calls if "result" not in c), None
        )
        if call:
            call["result"] = {"text": text, "isError": True} if is_error else {"text": text}


def read_request(protocol: str, body: Any) -> dict[str, Any]:
    """Offered tools and the tool-call history from a chat request body."""
    request = body if isinstance(body, dict) else {}
    history = _History()
    if protocol == "openai-chat":
        offered = [
            _str(t["function"].get("name"))
            for t in _arr(request.get("tools"))
            if isinstance(t, dict) and isinstance(t.get("function"), dict)
        ]
        for message in _arr(request.get("messages")):
            if not isinstance(message, dict):
                continue
            if message.get("role") == "assistant":
                for call in _arr(message.get("tool_calls")):
                    if isinstance(call, dict) and isinstance(call.get("function"), dict):
                        history.call(call.get("id"), _str(call["function"].get("name")), _parse_args(call["function"].get("arguments")))
            if message.get("role") == "tool":
                history.result(message.get("tool_call_id"), _flatten(message.get("content")))
    elif protocol == "openai-responses":
        offered = [
            _str(t.get("name"))
            for t in _arr(request.get("tools"))
            if isinstance(t, dict) and t.get("type") == "function"
        ]
        for item in _arr(request.get("input")):
            if not isinstance(item, dict):
                continue
            if item.get("type") == "function_call":
                history.call(item.get("call_id"), _str(item.get("name")), _parse_args(item.get("arguments")))
            if item.get("type") == "function_call_output":
                history.result(item.get("call_id"), _flatten(item.get("output")))
    else:
        offered = [_str(t.get("name")) for t in _arr(request.get("tools")) if isinstance(t, dict)]
        for message in _arr(request.get("messages")):
            if not isinstance(message, dict):
                continue
            for block in _arr(message.get("content")):
                if not isinstance(block, dict):
                    continue
                if message.get("role") == "assistant" and block.get("type") == "tool_use":
                    history.call(block.get("id"), _str(block.get("name")), block.get("input") or {})
                if message.get("role") == "user" and block.get("type") == "tool_result":
                    history.result(block.get("tool_use_id"), _flatten(block.get("content")), block.get("is_error") is True)
    return {
        "model": _str(request.get("model")) or "tracedojo-scripted",
        "stream": request.get("stream") is True,
        "offered_tools": [name for name in offered if name],
        "history": history.calls,
    }


def _json(body: Any) -> Response:
    return {"status": 200, "headers": {"content-type": "application/json"}, "body": dumps(body)}


def _sse(events: list[tuple[str | None, Any]], done: bool = False) -> Response:
    body = "".join(
        (f"event: {event}\n" if event else "") + f"data: {dumps(data)}\n\n" for event, data in events
    )
    return {
        "status": 200,
        "headers": {"content-type": "text/event-stream", "cache-control": "no-cache"},
        "body": body + ("data: [DONE]\n\n" if done else ""),
    }


def _chat(turn: dict[str, Any], model: str, stream: bool, rid: str) -> Response:
    head = {"id": f"chatcmpl-{rid}", "created": int(time.time()), "model": model}
    tool = turn["kind"] == "tool"
    finish = "tool_calls" if tool else "stop"
    args = dumps(turn["args"]) if tool else ""
    if not stream:
        message = (
            {"role": "assistant", "content": None, "refusal": None,
             "tool_calls": [{"id": f"call_{rid}", "type": "function", "function": {"name": turn["name"], "arguments": args}}]}
            if tool
            else {"role": "assistant", "content": turn["text"], "refusal": None}
        )
        return _json({
            **head,
            "object": "chat.completion",
            "choices": [{"index": 0, "finish_reason": finish, "logprobs": None, "message": message}],
            "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
        })

    def chunk(delta: dict, finish_reason: str | None = None) -> tuple[None, dict]:
        return None, {**head, "object": "chat.completion.chunk",
                      "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason, "logprobs": None}]}

    body = (
        [chunk({"tool_calls": [{"index": 0, "id": f"call_{rid}", "type": "function", "function": {"name": turn["name"], "arguments": ""}}]}),
         chunk({"tool_calls": [{"index": 0, "function": {"arguments": args}}]})]
        if tool
        else [chunk({"content": turn["text"]})]
    )
    return _sse([chunk({"role": "assistant", "content": None if tool else ""}), *body, chunk({}, finish)], True)


def _responses(turn: dict[str, Any], model: str, stream: bool, rid: str) -> Response:
    tool = turn["kind"] == "tool"
    item = (
        {"type": "function_call", "id": f"fc_{rid}", "call_id": f"call_{rid}", "name": turn["name"],
         "arguments": dumps(turn["args"]), "status": "completed"}
        if tool
        else {"type": "message", "id": f"msg_{rid}", "role": "assistant", "status": "completed",
              "content": [{"type": "output_text", "text": turn["text"], "annotations": []}]}
    )

    def response(status: str, output: list) -> dict:
        return {
            "id": f"resp_{rid}", "object": "response", "created_at": int(time.time()), "status": status,
            "model": model, "output": output, "error": None, "incomplete_details": None,
            "instructions": None, "metadata": {}, "parallel_tool_calls": True, "temperature": 1,
            "top_p": 1, "tool_choice": "auto", "tools": [],
            "usage": {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0,
                      "input_tokens_details": {"cached_tokens": 0},
                      "output_tokens_details": {"reasoning_tokens": 0}},
        }

    if not stream:
        return _json({**response("completed", [item]), **({} if tool else {"output_text": turn["text"]})})
    sequence = 0

    def event(kind: str, data: dict) -> tuple[str, dict]:
        nonlocal sequence
        sequence += 1
        return kind, {"type": kind, "sequence_number": sequence - 1, **data}

    at = {"item_id": item["id"], "output_index": 0}
    created = event("response.created", {"response": response("in_progress", [])})
    progress = event("response.in_progress", {"response": response("in_progress", [])})
    if tool:
        body = [
            event("response.output_item.added", {"output_index": 0, "item": {**item, "arguments": "", "status": "in_progress"}}),
            event("response.function_call_arguments.delta", {**at, "delta": item["arguments"]}),
            event("response.function_call_arguments.done", {**at, "name": turn["name"], "arguments": item["arguments"]}),
        ]
    else:
        text = turn["text"]
        body = [
            event("response.output_item.added", {"output_index": 0, "item": {**item, "content": [], "status": "in_progress"}}),
            event("response.content_part.added", {**at, "content_index": 0, "part": {"type": "output_text", "text": "", "annotations": []}}),
            event("response.output_text.delta", {**at, "content_index": 0, "delta": text, "logprobs": []}),
            event("response.output_text.done", {**at, "content_index": 0, "text": text, "logprobs": []}),
            event("response.content_part.done", {**at, "content_index": 0, "part": {"type": "output_text", "text": text, "annotations": []}}),
        ]
    return _sse([
        created,
        progress,
        *body,
        event("response.output_item.done", {"output_index": 0, "item": item}),
        event("response.completed", {"response": response("completed", [item])}),
    ])


def _anthropic(turn: dict[str, Any], model: str, stream: bool, rid: str) -> Response:
    tool = turn["kind"] == "tool"
    block = (
        {"type": "tool_use", "id": f"toolu_{rid}", "name": turn["name"], "input": turn["args"]}
        if tool
        else {"type": "text", "text": turn["text"]}
    )
    stop = "tool_use" if tool else "end_turn"
    message = {"id": f"msg_{rid}", "type": "message", "role": "assistant", "model": model, "stop_sequence": None}
    usage = {"input_tokens": 0, "output_tokens": 0}
    if not stream:
        return _json({**message, "content": [block], "stop_reason": stop, "usage": usage})

    def event(kind: str, data: dict) -> tuple[str, dict]:
        return kind, {"type": kind, **data}

    return _sse([
        event("message_start", {"message": {**message, "content": [], "stop_reason": None, "usage": usage}}),
        event("content_block_start", {"index": 0, "content_block": {**block, "input": {}} if tool else {"type": "text", "text": ""}}),
        event("content_block_delta", {"index": 0, "delta": {"type": "input_json_delta", "partial_json": dumps(turn["args"])}
                                      if tool else {"type": "text_delta", "text": turn["text"]}}),
        event("content_block_stop", {"index": 0}),
        event("message_delta", {"delta": {"stop_reason": stop, "stop_sequence": None}, "usage": {"output_tokens": 0}}),
        event("message_stop", {}),
    ])


def write_response(protocol: str, turn: dict[str, Any], *, model: str, stream: bool, id: str) -> Response:
    render = {"openai-chat": _chat, "openai-responses": _responses}.get(protocol, _anthropic)
    return render(turn, model, stream, id)


def error_response(protocol: str | None, status: int, message: str) -> Response:
    body = (
        {"type": "error", "error": {"type": "not_found_error" if status == 404 else "invalid_request_error", "message": message}}
        if protocol == "anthropic-messages"
        else {"error": {"message": message, "type": "invalid_request_error", "param": None, "code": None}}
    )
    return {"status": status, "headers": {"content-type": "application/json"}, "body": dumps(body)}
