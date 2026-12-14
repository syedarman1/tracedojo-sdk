# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Syed Arman
"""``tracedojo explain``: what failed, what the agent saw, and what changed.

Mirrors ``explainFailures`` in the JavaScript SDK character for character, so a
report reads the same in the terminal whichever SDK produced or explains it.
"""

from __future__ import annotations

import re
from typing import Any, Optional

from ._json import dumps
from .errors import TracedojoError
from .model import MODEL_UNUSED, SCRIPTED_MODEL_LABEL, used_scripted_model
from .schema import parse_batch

MAX_EVENTS = 10
# Older reports called every commit hidden, even ones whose result the agent
# received. Recompute that from the events instead.
_STALE_HIDDEN = re.compile(r" Hidden from the agent\.\Z")


def _clip(text: str, limit: int = 300) -> str:
    """Cut at ``limit`` UTF-16 code units, as JavaScript's ``slice`` does."""
    units = text.encode("utf-16-le", "surrogatepass")
    if len(units) // 2 <= limit:
        return text
    return units[: limit * 2].decode("utf-16-le", "surrogatepass") + "…"


def _describe(event: dict[str, Any]) -> str:
    if "payload" not in event:
        return _clip(event["detail"])
    return f"{_clip(event['detail'], 150)} {_clip(dumps(event['payload']), 200)}"


def _replaces_response(run: dict[str, Any], fault: dict[str, Any], event: dict[str, Any]) -> bool:
    """Whether a fault on this call took the place of the tool's real response."""
    # A duplicate delivery returns the first response; the repeat after the fault is hidden.
    if run["scenario"]["fault"]["type"] == "duplicate_delivery":
        return fault["sequence"] < event["sequence"]
    return fault["sequence"] > event["sequence"]


def _hidden_response(run: dict[str, Any], fault: dict[str, Any]) -> Optional[dict[str, Any]]:
    """The real response a fault kept from the agent, if the report recorded one."""
    if "callId" not in fault:
        return None
    candidates = [
        e
        for e in run["events"]
        if e["kind"] == "tool_result"
        and e["visibility"] == "evaluator"
        and e.get("callId") == fault["callId"]
        and _replaces_response(run, fault, e)
    ]
    if not candidates:
        return None
    return candidates[0] if run["scenario"]["fault"]["type"] == "duplicate_delivery" else candidates[-1]


def _describe_mutation(run: dict[str, Any], event: dict[str, Any]) -> str:
    """A state change, and whether the agent was given the result of the call that made it."""
    detail = _STALE_HIDDEN.sub("", event["detail"], count=1)
    note = ""
    if "callId" in event:
        same = [e for e in run["events"] if e.get("callId") == event["callId"]]
        delivered = any(e["kind"] == "tool_result" and e["visibility"] == "agent" for e in same)
        replaced = any(e["kind"] == "fault" and _replaces_response(run, e, event) for e in same)
        if not delivered:
            note = " No response reached the agent."
        elif not replaced:
            note = " The agent received this result."
        elif run["scenario"]["fault"]["type"] == "duplicate_delivery":
            note = " This was the duplicate delivery; the agent only received the first response."
        else:
            note = " The agent never received this result; it got the injected fault instead."
    text = f"{_clip(detail, 150)}{note}"
    if "payload" not in event:
        return text
    return f"{text} {_clip(dumps(event['payload']), 200)}"


def _tool(event: dict[str, Any]) -> str:
    return f" {event['tool']}" if event.get("tool") else ""


def _plural(n: int, word: str) -> str:
    return f"{n} {word}{'' if n == 1 else 's'}"


def _describe_run(run: dict[str, Any], n: int) -> str:
    """The fault, failed checks (when any), what the agent saw, and what changed in one run."""
    lines = [f"### {run['scenario']['id']}, trial {n}: {run['status']}"]
    fault = run["scenario"]["fault"]
    if fault["type"] == "none":
        lines.append("Fault: none (control).")
    else:
        target = fault["tool"] if "tool" in fault else "the model"
        fired = "triggered" if run["fault"]["triggered"] else "not triggered"
        lines.append(f"Fault: {fault['type']} on {target}, {fired}.")
    if run.get("issue"):
        lines.append(f"Issue: {run['issue']}.")
    if run.get("issue") == "model_unused":
        lines.append(MODEL_UNUSED)
    if run["status"] != "passed":
        lines.append("Failed checks:")
        for check in run["assertions"]:
            if check["passed"]:
                continue
            lines.append(f"- {check['label']}: {check['detail']}")
            if "expected" in check:
                lines.append(f"  expected {_clip(dumps(check['expected']))}")
            if "actual" in check:
                lines.append(f"  actual {_clip(dumps(check['actual']))}")
    faulted = [e for e in run["events"] if e["kind"] == "fault"]
    if faulted:
        lines.append("Injected faults (the agent never sees these):")
        for event in faulted[:MAX_EVENTS]:
            lines.append(f"- fault{_tool(event)}: {_describe(event)}")
            hidden = _hidden_response(run, event)
            if hidden is not None:
                lines.append(f"  hidden from the agent: {_clip(dumps(hidden.get('payload')), 200)}")
    lines.append("What the agent saw:")
    seen = [
        e
        for e in run["events"]
        if e["visibility"] == "agent" and e["kind"] in ("tool_result", "completion")
    ]
    for event in seen[:MAX_EVENTS]:
        lines.append(f"- {event['kind']}{_tool(event)}: {_describe(event)}")
    lines.append("What changed:")
    for event in [e for e in run["events"] if e["kind"] == "mutation"][:MAX_EVENTS]:
        tool = event["tool"] if event.get("tool") is not None else "state"
        lines.append(f"- {tool}: {_describe_mutation(run, event)}")
    return "\n".join(lines)


def explain_failures(batch_input: Any, scenario_id: Optional[str] = None) -> str:
    """Markdown describing every run in a report batch that did not pass: the fault,
    the failed checks, injected faults, what the agent saw, and what the tools changed.
    When every run passed, it says how many were controls and shows the same evidence
    for each fault run."""
    batch = parse_batch(batch_input)
    every = [*batch.get("failedControls", []), batch["baseline"], *batch["runs"]]
    scoped = [run for run in every if run["scenario"]["id"] == scenario_id] if scenario_id else every
    if scenario_id and not scoped:
        raise TracedojoError(f"No runs for scenario {scenario_id} in this report.")
    trial: dict[str, int] = {}
    numbered: list[tuple[dict[str, Any], int]] = []
    for run in scoped:
        n = trial.get(run["scenario"]["id"], 0) + 1
        trial[run["scenario"]["id"]] = n
        numbered.append((run, n))
    failing = [(run, n) for run, n in numbered if run["status"] != "passed"]
    if failing:
        body = "\n\n".join(_describe_run(run, n) for run, n in failing)
    else:
        fault_runs = [(run, n) for run, n in numbered if run["scenario"]["fault"]["type"] != "none"]
        controls = len(scoped) - len(fault_runs)
        kinds = [
            k
            for k in (
                _plural(controls, "control") if controls else "",
                _plural(len(fault_runs), "fault run") if fault_runs else "",
            )
            if k
        ]
        body = "\n\n".join(
            [f"All {len(scoped)} runs passed: {' and '.join(kinds)}."]
            + [_describe_run(run, n) for run, n in fault_runs]
        )
    return f"{SCRIPTED_MODEL_LABEL}\n\n{body}" if used_scripted_model(batch) else body
