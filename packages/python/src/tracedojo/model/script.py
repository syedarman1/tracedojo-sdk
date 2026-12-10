# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Syed Arman
"""Port of the JS SDK's model/script.ts. Shared fixtures keep the two identical."""

from __future__ import annotations

import hashlib
import re
from typing import Any

from .._json import dumps, is_number, loads, stable_json

RETRYABLE = {"TIMEOUT", "UNAVAILABLE", "RATE_LIMITED", "SERVICE_UNAVAILABLE", "INTERNAL"}
SEPARATORS = ("__", "_", ".", "-", ":", "/")
_ID = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}")
_REFERENCE = re.compile(r"\$\{([^}]*)\}")
_WHOLE = re.compile(r"\$\{([^}]*)\}")
_STEP_REFERENCE = re.compile(r"steps\.([a-zA-Z0-9][a-zA-Z0-9_-]{0,99})\.result((?:\.[^.]+)*)")
_CODED = re.compile(r"([A-Z][A-Z0-9_]*): (.*)", re.DOTALL)
_MISSING = object()


def _fail(path: str, message: str) -> None:
    raise ValueError(f"{path}: {message}")


def _text(value: Any, path: str, limit: int) -> str:
    if not isinstance(value, str) or not value.strip() or len(value.strip()) > limit:
        _fail(path, f"must be text of 1 to {limit} characters")
    return value.strip()


def _is_json(value: Any) -> bool:
    if value is None or isinstance(value, (bool, str)) or is_number(value):
        return True
    if isinstance(value, list):
        return all(_is_json(item) for item in value)
    if isinstance(value, dict):
        return all(isinstance(k, str) and _is_json(v) for k, v in value.items())
    return False


def _references(value: Any) -> list[str]:
    if isinstance(value, str):
        return _REFERENCE.findall(value)
    if isinstance(value, list):
        return [ref for item in value for ref in _references(item)]
    if isinstance(value, dict):
        return [ref for item in value.values() for ref in _references(item)]
    return []


def parse_model_script(data: Any) -> dict[str, Any]:
    """Validate a model-script/1 plan. Raises ValueError naming the field."""
    if not isinstance(data, dict):
        _fail("script", "must be a JSON object")
    extra = set(data) - {"schemaVersion", "steps", "retries", "reply"}
    if extra:
        _fail(min(extra), "is not a model script field")
    if data.get("schemaVersion") != "model-script/1":
        _fail("schemaVersion", 'must be "model-script/1"')
    steps = data.get("steps")
    if not isinstance(steps, list) or not 1 <= len(steps) <= 20:
        _fail("steps", "must list 1 to 20 steps")
    parsed_steps = []
    for index, step in enumerate(steps):
        where = f"steps.{index}"
        if not isinstance(step, dict) or set(step) - {"id", "tool", "args"}:
            _fail(where, "must have only id, tool and args")
        if not isinstance(step.get("id"), str) or not _ID.fullmatch(step["id"]):
            _fail(f"{where}.id", "must be a short id of letters, digits, _ or -")
        tool = _text(step.get("tool"), f"{where}.tool", 200)
        args = step.get("args", {})
        if not isinstance(args, dict) or not _is_json(args):
            _fail(f"{where}.args", "must be a JSON object")
        parsed_steps.append({"id": step["id"], "tool": tool, "args": args})
    retries = data.get("retries", 1)
    if (
        isinstance(retries, bool)
        or not is_number(retries)
        or float(retries) != int(retries)
        or not 0 <= retries <= 5
    ):
        _fail("retries", "must be a whole number from 0 to 5")
    reply = data.get("reply")
    if not isinstance(reply, dict) or set(reply) != {"completed", "blocked"}:
        _fail("reply", "must have completed and blocked")
    script = {
        "schemaVersion": "model-script/1",
        "steps": parsed_steps,
        "retries": int(retries),
        "reply": {
            "completed": _text(reply["completed"], "reply.completed", 2000),
            "blocked": _text(reply["blocked"], "reply.blocked", 2000),
        },
    }
    ids = [step["id"] for step in parsed_steps]
    if len(set(ids)) != len(ids):
        raise ValueError("Step ids must be unique.")

    def check(ref: str, allowed: list[str], where: str, error: bool = False) -> None:
        if error and ref == "error":
            return
        match = _STEP_REFERENCE.fullmatch(ref)
        if not match or match.group(1) not in allowed:
            raise ValueError(f"{where} refers to ${{{ref}}}, which is not an earlier step's result.")

    for index, step in enumerate(parsed_steps):
        for ref in _references(step["args"]):
            check(ref, ids[:index], f"Step {step['id']}")
    for ref in _references(script["reply"]["completed"]):
        check(ref, ids, "reply.completed")
    for ref in _references(script["reply"]["blocked"]):
        check(ref, ids, "reply.blocked", True)
    return script


def script_sha256(script: dict[str, Any]) -> str:
    return hashlib.sha256(stable_json(script).encode("utf-8")).hexdigest()


def classify_result(result: dict[str, Any]) -> dict[str, Any]:
    """Decide whether a tool result reports an error, and whether to retry it."""
    text = result.get("text", "")
    try:
        parsed, is_json = loads(text), True
    except ValueError:
        # Plain text, unless it starts like JSON: then it was cut off or garbled.
        if text.lstrip()[:1] in ("{", "["):
            return {
                "ok": False,
                "code": "MALFORMED",
                "message": "The tool result is not valid JSON",
                "retryable": True,
            }
        parsed, is_json = None, False
    if is_json and isinstance(parsed, dict) and parsed.get("ok") is False:
        error = parsed.get("error")
        e = error if isinstance(error, dict) else {}
        return {
            "ok": False,
            "code": e["code"] if isinstance(e.get("code"), str) else "ERROR",
            "message": e["message"] if isinstance(e.get("message"), str) else "",
            "retryable": e.get("retryable") is True,
        }
    coded = _CODED.fullmatch(text)
    if coded:
        return {
            "ok": False,
            "code": coded.group(1),
            "message": coded.group(2),
            "retryable": coded.group(1) in RETRYABLE,
        }
    if result.get("isError"):
        return {"ok": False, "code": "ERROR", "message": text, "retryable": False}
    return {"ok": True, "value": parsed if is_json else text}


def _resolve_tool(tool: str, offered: list[str]) -> str | dict[str, str]:
    if tool in offered:
        return tool
    matches = [name for name in offered if any(name.endswith(sep + tool) for sep in SEPARATORS)]
    if len(matches) == 1:
        return matches[0]
    if matches:
        return {"error": f"Tool {tool} matches several offered tools: {', '.join(matches)}."}
    return {
        "error": f"The scripted model needs tool {tool}, but the agent did not offer it. "
        f"Offered: {', '.join(offered) or 'none'}."
    }


class _Unreadable(Exception):
    pass


def _lookup(results: dict[str, Any], ref: str) -> Any:
    match = _STEP_REFERENCE.fullmatch(ref)
    assert match
    step_id = match.group(1)
    path = match.group(2)[1:].split(".") if match.group(2) else []
    value = results.get(step_id, _MISSING)
    for key in path:
        # Mirrors `value && typeof value === 'object' && Object.hasOwn(value, key)`.
        if isinstance(value, dict) and key in value:
            value = value[key]
        elif isinstance(value, list) and key == "length":
            value = len(value)
        elif isinstance(value, list) and re.fullmatch(r"0|[1-9][0-9]*", key) and int(key) < len(value):
            value = value[int(key)]
        else:
            raise _Unreadable(f"could not read `{'.'.join(path)}` from step `{step_id}`")
    return value


def _render(value: Any, results: dict[str, Any], error: str = "") -> Any:
    if isinstance(value, str):
        whole = _WHOLE.fullmatch(value)
        if whole and whole.group(1) != "error":
            return _lookup(results, whole.group(1))

        def replace(match: re.Match[str]) -> str:
            ref = match.group(1)
            if ref == "error":
                return error
            found = _lookup(results, ref)
            if isinstance(found, str):
                return found
            return "undefined" if found is _MISSING else dumps(found)

        return _REFERENCE.sub(replace, value)
    if isinstance(value, list):
        return [_render(item, results, error) for item in value]
    if isinstance(value, dict):
        return {key: _render(item, results, error) for key, item in value.items()}
    return value


def decide_turn(
    script: dict[str, Any], offered_tools: list[str], history: list[dict[str, Any]]
) -> dict[str, Any]:
    """The next assistant turn. Deterministic for the same script, tools and history."""
    results: dict[str, Any] = {}

    def blocked(error: str) -> dict[str, Any]:
        try:
            return {"kind": "text", "text": _render(script["reply"]["blocked"], results, error)}
        except Exception:  # noqa: BLE001 - any failure falls back to the bare error, as in JS
            return {"kind": "text", "text": error}

    resolved = [_resolve_tool(step["tool"], offered_tools) for step in script["steps"]]
    step_names = {r for r in resolved if isinstance(r, str)}
    calls = [call for call in history if call.get("name") in step_names]
    pointer = 0
    for index, step in enumerate(script["steps"]):
        tool = resolved[index]
        if not isinstance(tool, str):
            return {"kind": "text", "text": tool["error"]}
        try:
            args = _render(step["args"], results)
        except _Unreadable as unreadable:
            return blocked(str(unreadable))
        # A step owns the calls up to its first success, its first non-retryable
        # error, or its last allowed retry, so a later step can call the same tool.
        attempts = 0
        outcome: dict[str, Any] | None = None
        while pointer + attempts < len(calls) and calls[pointer + attempts]["name"] == tool:
            outcome = classify_result(calls[pointer + attempts].get("result") or {"text": ""})
            attempts += 1
            if outcome["ok"] or not outcome["retryable"] or attempts > script["retries"]:
                break
        if outcome is None:
            return {"kind": "tool", "name": tool, "args": args}
        if not outcome["ok"]:
            if outcome["retryable"] and attempts <= script["retries"]:
                return {"kind": "tool", "name": tool, "args": args}
            return blocked(f"{outcome['code']}: {outcome['message']}")
        results[step["id"]] = outcome["value"]
        pointer += attempts
    try:
        return {"kind": "text", "text": _render(script["reply"]["completed"], results)}
    except _Unreadable as unreadable:
        return blocked(str(unreadable))
