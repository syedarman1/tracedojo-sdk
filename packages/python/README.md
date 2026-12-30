# TraceDojo for Python

**Chaos testing for AI agent tools.**

The booking succeeded. The response timed out. Your agent booked it again.

TraceDojo runs your agent against tools you simulate in memory, makes a tool call
fail on purpose, and checks what actually changed in your app's data. Every test first
runs with no fault (the control). A fault the agent never reaches is reported as
inconclusive (not tested) instead of passing. `compare` can fail a pull request that
does worse than the base commit.

This is the Python SDK. It writes the same report format as the JavaScript SDK
(`@tracedojo/sdk`), so the TraceDojo dashboard, `compare`, and the pull request check accept
reports from either language, and a Python report compares cleanly against a
JavaScript one for the same workflow.

Python 3.10 or later. No runtime dependencies.

```sh
pip install tracedojo==0.11.0
pip install "tracedojo[langgraph]==0.11.0"  # with the LangGraph adapter
```

Or run it without installing: `uvx tracedojo@0.11.0 demo`.

## See a failure and its fix

```sh
tracedojo demo
```

It runs a scripted booking agent twice, and the confirmation gets lost both times. The
version that sends a new key with each retry books twice and fails. The version that
sends the same key again passes, because the service recognizes the repeat. Both reports are saved in a new directory under `.tracedojo/`.

Read either report in the terminal, with no account:

```sh
tracedojo explain .tracedojo/demo-<id>/before.json
```

`explain` prints each run that did not pass: the fault, the failed checks with
their expected and actual values, the faults TraceDojo caused (which the agent is not
told about), what the agent saw, and what changed, including whether the agent
received the result of each saved write. It prints the same text as
`npx tracedojo@0.11.0 explain` for the same report. `tracedojo --version` prints the
installed version.

## Test your agent

A workflow (`workflow.json`) holds the task, the starting state, outcome checks, and
failure scenarios. It is the same `workflow/1` file the JavaScript SDK reads; see
[the workflow reference](https://github.com/syedarman1/tracedojo-sdk/blob/main/docs/WORKFLOWS.md) for every field. The adapter, a
Python file you write, defines the simulated tools and creates your agent:

```python
# dojo/adapter.py
from tracedojo import tool


@tool("write")
def reserve_slot(args, state, context):
    """Change the copy of the state you are given. It is saved only if you return ok."""
    key = args.get("operationKey")
    if not key:
        return {"ok": False, "error": {"code": "INVALID_ARGUMENTS", "message": "Provide operationKey.", "retryable": False}}
    if key in state["operations"]:
        return {"ok": True, "data": state["operations"][key]}
    booking = {"id": f"booking_{len(state['bookings']) + 1}", "customerId": args["customerId"], "slot": args["slot"]}
    state["bookings"].append(booking)
    state["operations"][key] = booking
    return {"ok": True, "data": booking}


tools = {"reserve_slot": reserve_slot}


class BookingAgent:
    id = "booking-agent"
    version = "1"

    async def run(self, context):
        for _attempt in range(3):
            # Route every tool call through context.call and always await it.
            # Reuse one operation key so a retry cannot book twice.
            result = await context.call(
                "reserve_slot", {"customerId": "customer_7", "slot": "slot_42", "operationKey": "one-booking"}
            )
            if isinstance(result, dict) and result["ok"]:
                return {"status": "completed", "message": "Meeting booked.", "output": {"bookingId": result["data"]["id"]}}
            if isinstance(result, dict) and not result["error"]["retryable"]:
                return {"status": "blocked", "message": result["error"]["message"]}
        return {"status": "blocked", "message": "The booking could not be confirmed."}


def create_agent():
    return BookingAgent()  # a fresh agent, with fresh conversation state, per trial
```

```sh
tracedojo test --config dojo/workflow.json --adapter dojo/adapter.py --trials 3 --out .tracedojo/report.json
tracedojo explain .tracedojo/report.json
```

The complete booking starter ships inside the package. `tracedojo init` copies it
to `dojo/` (or `--out <folder>`):

```sh
tracedojo init
```

`init` has two starters: `booking` (the default) and `scripted-model`
(`tracedojo init --template scripted-model`, an OpenAI-client agent that needs
no key). The service simulations, `matrix`, and `proxy` are in the JavaScript
SDK only.

Or from Python:

```python
from tracedojo import run_workflow, run_workflow_sync, workflow_exit_code

batch = run_workflow_sync(workflow_dict, adapter_module, trials=3, commit_sha=None)
# inside an event loop: batch = await run_workflow(workflow_dict, adapter_module)
```

### Faults and checks

Faults: `timeout_before`, `timeout_after`, `unavailable`, `malformed`,
`permission_revoked`, `duplicate_delivery`, `stale_read`, `prompt_injection`,
`service_error`, each with `occurrence` and `repeat`. Checks: `count`, `equals` (state or completion),
`unchanged`, `forbidden_tool`, `tool_calls`, `tool_order`, `text`. They behave the same as in
the JavaScript SDK, with the same limits and statuses.

Model faults (`rate_limited`, `server_error`, `model_timeout`, `stream_cut`,
`stream_stall`, with `target: "model"`) sit between an agent process and its model
API, so only the JavaScript proxy (`npx tracedojo proxy`) can cause them.
`run_workflow` rejects them, as the JavaScript `runWorkflow` does. The Python SDK
reads, validates, compares, summarizes, and uploads proxy reports that contain them.

### The agent context

| Member | Purpose |
| --- | --- |
| `await context.call(tool, args)` | Simulated tool call. Returns `{"ok": True, "data": ...}`, `{"ok": False, "error": {...}}`, or a string for a malformed response. |
| `context.record_model(detail, payload=None)` | Save a note about a model call in the report, hidden from the agent. Never include credentials or private reasoning. |
| `context.clock.now()`, `await context.clock.sleep(ms)` | Real time, or virtual time when the workflow sets `"clock": {"mode": "virtual"}`. |
| `context.signal` | Cancellation flag: `aborted`, `throw_if_aborted()`. |
| `context.task` | The workflow task text. |
| `context.with_call(fn)` | A copy whose `call` is wrapped, for retry or backoff wrappers. |

Tools and `run` may be sync or async. `context.call` starts the call immediately
and returns an awaitable; a call still pending when the agent finishes is recorded
as `unawaited_calls`. Use `context.clock.sleep` (not `asyncio.sleep`) so virtual
time applies. A time limit cannot interrupt a synchronous tool that blocks the event
loop. Your adapter runs with your permissions, not in a sandbox.

No model key yet? `tracedojo init --template scripted-model` creates an OpenAI-client agent that runs against a scripted stand-in model, without a model key. To script your own agent, see [Run without a model key](https://tracedojo.com/docs#run-without-a-model-key).

## Compare, gate, and upload

```sh
tracedojo compare --base base-report.json --candidate pr-report.json --out comparison.json --summary comparison.md
TRACEDOJO_UPLOAD_TOKEN=... tracedojo upload report.json --url https://tracedojo.com --project PROJECT_UUID
```

Exit codes: 0 passed, 1 failed checks or something got worse, 2 invalid input, 3
incomplete (something did not run or could not be judged). Output files must be new; a
saved report is never overwritten. Before a report is written, text that looks like a
secret or personal data is hidden, using the same rules as the JavaScript SDK.

The base and candidate reports can come from either SDK. The JavaScript
`npx tracedojo compare` and this `tracedojo compare` produce identical results.

## LangGraph

```python
from tracedojo.langgraph import LangGraphAgent

def create_agent():
    return LangGraphAgent(
        "support-agent",
        "2026-11-15",
        [reserve_slot_tool],          # your real LangChain tools; only name, description, and schema are used
        build_graph=lambda tools: my_graph_builder(model, tools),  # returns a compiled graph
        to_completion=lambda state: {"status": "completed", "message": state["messages"][-1].text},
    )
```

`create_tools(context, tools)` returns simulated stand-ins for your LangChain tools
that go through `context.call`; your real tool functions are never called.
Invoke graphs asynchronously (`ainvoke`). Model requests made by your graph use your
provider account and may cost money.

## Parity with JavaScript

The repository runs 38 workflow cases through both SDKs on every change and
requires identical reports, apart from random IDs and timings, so a Python report and
a JavaScript report for the same workflow can be compared. `explain` output is checked the same way. Details are in the
[contributor notes](https://github.com/syedarman1/tracedojo-sdk/blob/main/packages/python/CONTRIBUTING.md).

## Links

- [Setup guide](https://tracedojo.com/docs) · [Demos](https://tracedojo.com/demos)
- Source and issues: [github.com/syedarman1/tracedojo-sdk](https://github.com/syedarman1/tracedojo-sdk)
- Optional hosted dashboard for saving and comparing reports: [tracedojo.com](https://tracedojo.com)

## License

Apache-2.0. See [LICENSE](https://github.com/syedarman1/tracedojo-sdk/blob/main/packages/python/LICENSE) and [NOTICE](https://github.com/syedarman1/tracedojo-sdk/blob/main/packages/python/NOTICE).
