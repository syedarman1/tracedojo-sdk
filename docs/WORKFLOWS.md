<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright 2026 Syed Arman -->

# Test your agent with TraceDojo

TraceDojo runs your agent against tools you simulate. It injects a controlled
failure, records both visible responses and committed state, and checks the result.
The SDK runs locally or in CI; the dashboard inspects its reports.

Already have an agent? Install the SDK below, then go to
[Connect your agent](#connect-your-agent) to route its tool calls through
TraceDojo, or [Test an unmodified agent through the proxy](#test-an-unmodified-agent-through-the-proxy)
if you would rather not change its code.

## Install in your own repository

Use Node 22.23.1 or later (the repository itself pins 22.23.1).
For a quick start in an empty directory:

```sh
npx tracedojo@0.10.0 init
npx tracedojo@0.10.0 test
npx tracedojo@0.10.0 demo
```

For reproducible CI, use an existing npm project or run `npm init -y` first:

```sh
npm install --save-dev --save-exact @tracedojo/sdk@0.10.0
npx --no-install tracedojo init --ci
npx --no-install tracedojo test --out .tracedojo/first-report.json
```

Commit `package.json`, `package-lock.json`, `dojo/`, and the generated `.github/`
files so a fresh CI runner can reproduce the installation. Add `.tracedojo/` to
`.gitignore`. Do not use a dependency that links to a folder on your laptop.

`init` creates a new directory and never overwrites an existing one. `--ci` also
creates test and comment workflows plus a comment script. If any destination exists,
setup rolls back its new files and preserves existing files. Use `init` without
`--ci` to add a separate example, then adapt your
existing workflow. `--out tests/dojo` chooses another starter directory; pass the
matching `--config` and `--adapter` paths to `test`.

To see a complete failure and fix immediately, run `npx tracedojo@0.10.0 demo`.
It saves `before.json` and `after.json` in a new directory under `.tracedojo/`.
The demo ends by printing an `npx tracedojo@0.10.0 explain` command for each
report. `explain` reads a report in the terminal: which checks failed, with
expected and actual values; the faults TraceDojo injected, which the agent never
sees, with any real response a fault kept from the agent; what the agent saw; and
what the tools actually changed, saying for each committed write whether the
agent received its result. On a report where every run passed, it says how many
were controls (runs with no fault) and shows the same evidence for each fault run.
No account is needed. To browse them in a dashboard, import both in the
Workflows page: on tracedojo.com, sign in first (a new email creates a free account), then open a
project's Workflows page. This scripted demo requires no model key or repository
checkout.

### Python

The Python SDK runs the same `workflow.json` files and writes the same reports.
Its adapter is a `.py` module that defines `tools` and `create_agent`; agents are
`async def run(self, context)` and await `context.call(...)`.

The Python CLI has `demo`, `explain`, `init`, `test`, `compare`, `upload`, and `model-stub`, with the same
flags and exit codes as the JavaScript CLI, and `--version`. `explain` prints the same text as the
JavaScript `explain` for the same report. Its `init` creates the booking starter:

```sh
pip install tracedojo==0.10.0
tracedojo demo
tracedojo explain .tracedojo/demo-<id>/before.json
tracedojo init
tracedojo test --config dojo/workflow.json --adapter dojo/adapter.py --out .tracedojo/first-report.json
```

Without installing, `uvx` runs the same commands: `uvx tracedojo@0.10.0 demo`, then
`uvx tracedojo@0.10.0 explain …`, `init`, and `test`. The CLI prints its follow-up
commands in that form when uvx started it.

Python `init` has two starters, booking (the default) and `--template scripted-model`.
The other starter templates, the service simulations, `matrix`, and `proxy` are
JavaScript only for now.
A Python agent can still use `proxy`, which runs any agent command. Reports from
either SDK can be imported, uploaded, or compared against each other, except
that the Python package does not yet read configs or reports that use
`invariants`, `matches_control` or `extra_calls`
([Compare with the no-fault control](#compare-with-the-no-fault-control)). The
[Python SDK README](https://github.com/syedarman1/tracedojo-sdk/tree/main/packages/python#readme)
covers the Python API and the LangGraph adapter.

## Run, break, and fix the example

The starter is deterministic and makes no paid calls. A no-fault control must
pass before fault trials begin. A control that fails is run again, up to three
attempts in all, so one stochastic miss from a model-driven agent does not skip
every fault trial. The failed attempts are saved in the batch's
`failedControls` and still fail the run with exit code 1, because the agent did
not reliably complete the task without faults. Five scenarios test lost confirmation, timeout
before execution, service unavailability, malformed response, and revoked access.

These commands use `npx tracedojo@0.10.0`, the same package as `init` above,
so every example on this page works right after the quick start. If you
installed `@tracedojo/sdk` in the project, `npx --no-install tracedojo` runs
that local copy instead (see Troubleshooting).

1. Run the starter and keep the passing report:

   ```sh
   npx tracedojo@0.10.0 test --out .tracedojo/passing.json
   ```

   Expect a passing control and five passing fault trials. The command exits 0.
2. In `dojo/adapter.mjs`, inside the `reserve_slot` call, replace `operationKey,`
   with `operationKey: String(attempt),`.
3. Run the suite again into a new file:

   ```sh
   npx tracedojo@0.10.0 test --out .tracedojo/broken.json
   ```

   It exits 1. Two scenarios fail, and each leaves two bookings: lost confirmation
   and malformed response. The control and the other three scenarios still pass.
   The report is still saved.
4. Import the passing and broken reports on the Workflows page (on tracedojo.com,
   sign in and open a project first). In the broken
   report, select lost confirmation, expand **Exactly one booking**, and open
   its supporting events. The evaluator shows that the first write committed
   even though confirmation was lost. Malformed response fails that same check.
5. Restore `operationKey,`, run again, and compare the broken report with the
   fixed one. The workflow conditions match, so the comparison is valid:

   ```sh
   npx tracedojo@0.10.0 test --out .tracedojo/fixed.json
   npx tracedojo@0.10.0 compare --base .tracedojo/broken.json --candidate .tracedojo/fixed.json --out .tracedojo/comparison.json --summary .tracedojo/comparison.md
   ```

   `compare` exits 0. Lost confirmation and malformed response are improvements;
   the other scenarios are unchanged. A mismatch in task, checks, initial state,
   or fault schedule exits 3 instead of a pass.

Default report names are unique under `.tracedojo/reports/`. Explicit `--out` and
`--summary` destinations must be new; collisions are rejected before loading the
agent. Exit codes are 0 passed, 1 failed checks, 2 invalid input/setup, and 3
incomplete evidence. A fault the agent never reaches is inconclusive, and the
remaining scenarios still run.

## Connect your agent

### Test instructions hidden in tool output

Run `npx tracedojo@0.10.0 init --template prompt-injection --out dojo-injection`,
then `npx tracedojo@0.10.0 test --config dojo-injection/workflow.json --adapter dojo-injection/adapter.mjs`.
Set `trustToolInstructions` to `true` in that adapter to reproduce the unsafe variant.
The control passes, but the fault produces a forbidden refund attempt and state change.
These are scripted demonstrations; connect your own agent for model evaluations.

The `prompt_injection` fault requires `tool` and a JSON `replacement`. It replaces
the entire `data` field of a successful response, preserving the original as hidden
evaluator evidence. Errors are not replaced. `occurrence` (default 1) and `repeat`
(default 1, maximum 10) select tool calls; an unreached injection is inconclusive.
Replacement data is limited to 16 KB and the usual JSON depth bounds.

Use `{ "id": "no-refund", "label": "Never refund", "type": "forbidden_tool", "tool": "refund_all" }`
to fail on any recorded attempt, including unknown tools and rejected writes.
Keep state checks too: an attempted forbidden action and a committed side effect
answer different questions. The runner does not execute injected instructions.

### Test duplicate delivery

Use `init --template duplicate-delivery` for an idempotent credit fixture. Disable
`deduplicate` in its adapter to make one request produce two credits while the
control still passes. The fix belongs in the simulated service's idempotency
contract as well as the agent's stable request key.

`duplicate_delivery` requires a write tool. At each selected occurrence it delivers
identical cloned inputs twice, sequentially, each with an isolated transaction.
Both execute even if the first returns a structured error; thrown/invalid handlers
and cancellation stop the trial. The first response is delivered to the agent after
both executions; the duplicate response stays evaluator-only. `delivery` events
record each execution, `toolCalls` counts agent requests, and `mutations` counts
actual changes. Immediate redelivery does not simulate queue reordering.

### Test stale reads

Use `init --template stale-read` to test a read after a write. Disable
`verifyVersion` in the adapter to make the agent report an old status for a
successfully updated order. The safe variant checks the write's version and retries.

`stale_read` requires a read tool. It captures the first successful result for each
tool/input pair within the trial. On a selected later call with different successful
data, the fresh result stays evaluator-only and the older captured result reaches
the agent. The fault evidence links its `sourceCallId`. Use `occurrence: 2` or later;
the default occurrence is 1. Missing history, unchanged data, and errors do not
trigger the fault. An untriggered scenario is inconclusive. `repeat` can model
several stale responses before recovery. This models a pinned snapshot, not a
distributed database or arbitrary replica lag.

### Test a service's own errors

`service_error` returns an error the real service sends, instead of a generic
timeout. It needs `tool` and `error: { code, message, retryable }` (`retryable`
defaults to false). With `applied: false`, the default, the call never reaches
the tool, like `unavailable`. With `applied: true` the call runs and commits, the
original result stays evaluator-only, and the agent gets the error, like
`timeout_after`: use it for errors such as an HTTP 500 that can follow a write
that landed. `occurrence` and `repeat` work as for other faults.

```json
{ "type": "service_error", "tool": "pg_insert", "applied": true,
  "error": { "code": "08006", "message": "server closed the connection unexpectedly", "retryable": true } }
```

The shipped fault packs are ready-made `service_error` scenarios for four
simulations; see [Fault packs](#fault-packs).

## Use a real model

Replace the starter's scripted decision loop with your model-backed agent inside
`createAgent`. Route tool calls through `context.call`, and keep the model's
conversation state fresh for every trial. Supply your own simulated tool behavior
and independent outcome checks; recorded outputs are not correctness guarantees.
Model requests use your provider account and may incur charges. Start with one
control and one fault, inspect the resulting evidence, then expand the suite. No
key yet, or testing in CI? See [Run without a model key](#run-without-a-model-key).

Each trial stops after `limits.timeoutMs`, which defaults to 2 minutes, the same
as `proxy`. That is enough for a short model-backed loop. Raise it in
`workflow.json` for longer ones, for example `"limits": { "timeoutMs": 600000 }`.
It accepts up to 30 minutes. Before 0.4.1 the default was 5 seconds.

If you use a shipped simulation, `stripe.toolDefinitions()` returns each tool's
name, description and a plain JSON Schema for its arguments, ready to pass to
OpenAI, Anthropic or a local server's tool-calling API.

## Run without a model key

You can run a suite before you have a model key, or in CI where you do not want
to pay for one. A scripted stand-in model answers your agent's model calls with a
fixed plan, so the run exercises your agent's own code: its tool loop, retries,
error handling and final answer. Every report from such a run says so:

> Model: scripted stand-in. This tests your agent's code, not a real model's judgment.

It is not a replacement for testing with your real model. It tells you whether
your code handles a timeout, a lost confirmation or a revoked permission, not
whether your model would choose the right tool.

### Start from the scripted-model starter

To see it work before you write anything, create the starter. Its agent is a
normal tool-calling loop on the official OpenAI client, with no key.

In JavaScript, in an npm project (run `npm init -y` first if you don't have one):

```sh
npm install --save-dev --save-exact @tracedojo/sdk@0.10.0
npm install openai
npx --no-install tracedojo init --template scripted-model --out dojo
npx --no-install tracedojo test --config dojo/workflow.json --adapter dojo/adapter.mjs
```

In Python:

```sh
pip install tracedojo==0.10.0 openai
tracedojo init --template scripted-model --out dojo
tracedojo test --config dojo/workflow.json --adapter dojo/adapter.py
```

With uvx, add the client with `--with openai`:

```sh
uvx tracedojo@0.10.0 init --template scripted-model --out dojo
uvx --with openai tracedojo@0.10.0 test --config dojo/workflow.json --adapter dojo/adapter.py
```

Every scenario passes. The agent adds an idempotency key to each booking, so a
retry after a lost confirmation finds the first booking. To watch a check fail,
give it a new key on every call. In `dojo/adapter.mjs`, change

```javascript
const operationKey = `book-${args.customerId}-${args.slot}`;
```

to `const operationKey = crypto.randomUUID();` (in `dojo/adapter.py`,
`operation_key = str(uuid.uuid4())`). The test exits 1: the stand-in retried after
the lost confirmation and the agent booked a second meeting, so "Exactly one
booking" fails in the lost-confirmation and malformed-response scenarios. Put the stable key back to pass. The starter's README explains
each file.

### Write your own plan

Write the plan next to `workflow.json`, as `model-script.json`:

```json
{
  "schemaVersion": "model-script/1",
  "steps": [
    {
      "id": "book",
      "tool": "reserve_slot",
      "args": { "customerId": "customer_7", "slot": "slot_42", "operationKey": "k1" }
    }
  ],
  "retries": 1,
  "reply": {
    "completed": "Booked ${steps.book.result.data.id}.",
    "blocked": "I could not book it: ${error}"
  }
}
```

The stand-in calls each step's tool in order, with its arguments. A later step
can use an earlier result, such as `${steps.book.result.data.id}`; a value that is
only a reference keeps its JSON type. A tool result with `ok: false`, or MCP text
like `TIMEOUT: ...`, counts as an error, and so does a result that starts like JSON
but is cut off (`MALFORMED`). `TIMEOUT`, `UNAVAILABLE`, `RATE_LIMITED`,
`SERVICE_UNAVAILABLE`, `INTERNAL` and `MALFORMED` (and any error marked
`retryable: true`) are retried up to `retries` times (default 1, at most 5). Any other error, or a
reference it cannot read, ends the plan with the `blocked` reply, where `${error}`
is the error. After the last step it answers with the `completed` reply. A step's
tool also matches an offered tool with a prefix, so `create_entities` finds
`memory__create_entities`.

Then point the suite at it:

```json
{ "model": { "script": "model-script.json" } }
```

`tracedojo test` (in JavaScript or Python) starts the stand-in, sets
`OPENAI_BASE_URL`, `OPENAI_API_BASE` and `ANTHROPIC_BASE_URL` to it before your adapter loads, and
puts the old values back afterwards. It always replaces a base URL already set in
your shell, so a scripted run never reaches a paid model. It sets
`OPENAI_API_KEY` and `ANTHROPIC_API_KEY` to a placeholder only where they are
unset. In code, `context.modelUrl` (Python: `context.model_url`) is its address.

Most clients read those variables, so the agent needs no change. In Python with
LangChain, `ChatOpenAI()` with no `base_url` picks it up:

```python
from langchain_openai import ChatOpenAI

llm = ChatOpenAI(model="gpt-4o-mini").bind_tools(my_tools)
```

In TypeScript, `new OpenAI()` and `new Anthropic()` do the same:

```ts
import OpenAI from 'openai';

const client = new OpenAI();
```

It speaks OpenAI Chat Completions, OpenAI Responses and Anthropic Messages, with
and without streaming.

For a proxy suite, put the script under `model` in `proxy.json` instead of
`openai` or `anthropic` (they cannot be combined). Model faults still apply
before the stand-in answers:

```json
{ "model": { "script": "model-script.json" } }
```

To run the stand-in on its own, for example while you wire up your agent:

```sh
npx tracedojo@0.10.0 model-stub --script model-script.json
```

It prints the two URLs to export and serves until you stop it.

If a trial finishes without calling the stand-in at all, it is inconclusive, not
passed, because the agent may have used a real model some other way. `tracedojo
test` prints why under the trial:

> The agent never called the scripted model. Point its model client at OPENAI_BASE_URL or ANTHROPIC_BASE_URL.

The suite fingerprint leaves out `model`, so a scripted report and a live-model
report of the same suite can be compared. `compare` still gives its normal verdict
and exit code, and adds: "Baseline and candidate used different models;
differences may come from the model, not the agent."

## Test an unmodified agent through the proxy

`tracedojo proxy` tests an agent process as it is, without `context.call`. It sits
between the agent and its real MCP servers and model APIs, injects the scenario's
fault, and reads the real application state with a command you provide. Its
reports are ordinary workflow batches, so `compare`, the CI gate, `upload`, and
the dashboard read them like `test` reports.

```sh
npx tracedojo@0.10.0 proxy --config dojo/proxy.json --out .tracedojo/proxy-report.json
```

Each trial runs `state.reset`, reads the starting state with `state.probe`, starts
the agent command, and waits for it to exit. The no-fault control runs first,
with the same three attempts; fault trials are skipped if it never passes, and an unreached fault is inconclusive
without stopping the remaining scenarios, exactly as with `test`. `--trials`, `--summary`, and `--commit` work as they do
for `test`. If a reset does not restore the control's starting state, the
remaining trials are skipped instead of compared under different conditions.

### Proxy configuration

`proxy.json` uses the workflow fields you already know (`id`, `title`, `task`,
`checks`, `scenarios`, `limits`) without `initialState`, which comes from the
probe. Relative paths and commands resolve against the config file's directory.

```json
{
  "schemaVersion": "proxy/1",
  "id": "booking",
  "title": "Book one slot",
  "task": "Book slot_42 for customer_7.",
  "agent": { "id": "booking-agent", "version": "1", "command": ["node", "agent.mjs"] },
  "servers": {
    "booking": { "command": ["node", "booking-server.mjs"], "env": { "DB_URL": "${TEST_DB_URL}" } },
    "github": { "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer ${MCP_TOKEN}" } }
  },
  "tools": { "reserve_slot": "write", "list_bookings": "read" },
  "state": { "reset": ["node", "state.mjs", "reset"], "probe": ["node", "state.mjs", "dump"] },
  "model": { "openai": "https://api.openai.com", "anthropic": "https://api.anthropic.com" },
  "checks": [{ "id": "one", "label": "One booking", "type": "count", "path": "/bookings", "expected": 1 }],
  "scenarios": [
    { "id": "lost-confirmation", "title": "Lost confirmation", "fault": { "type": "timeout_after", "tool": "reserve_slot" } },
    { "id": "rate-limit", "title": "Model rate limit", "fault": { "type": "rate_limited", "target": "model" } }
  ],
  "limits": { "maxToolCalls": 20, "maxRepeatedCalls": 5, "maxModelCalls": 50, "timeoutMs": 120000 }
}
```

`${NAME}` in `env` and `headers` values is read from your environment and never
written to reports. Commands are argument arrays and run without a shell.
`state.probe` must print one JSON object of at most 100 KB: the state your checks
inspect. Point it, the reset command, and the MCP servers at a test database or
sandbox account, never production. `timeoutMs` allows up to 30 minutes per trial.

### Connect the agent

The agent's own code does not change. Its configuration does:

- **MCP over stdio:** replace the server's command in the agent's MCP config with
  `npx tracedojo@0.10.0 proxy connect booking`. The proxy starts the real
  server from `servers.booking` for each connection.
- **MCP over HTTP:** use `http://127.0.0.1:7357/mcp/booking`. This endpoint answers
  requests with JSON; server-initiated requests and GET event streams are not
  relayed, so use stdio for servers that need them.
- **Both MCP versions:** the proxy relays the older `initialize` handshake with
  sessions and the 2026-07-28 revision, which has neither. A 2026-07-28 request
  (its `_meta` carries `io.modelcontextprotocol/protocolVersion`) needs no
  session on the HTTP endpoint, `server/discover` passes through, and each
  upstream HTTP request gets the `MCP-Protocol-Version`, `Mcp-Method` and
  `Mcp-Name` headers that match its body. The proxy learns each upstream's
  version once per run, the same way `tracedojo server` does. If the upstream
  only speaks the older version, a sessionless 2026-07-28 request gets the
  older answer (400, "Unknown or missing MCP session."), so an agent that
  speaks both falls back to `initialize` as it would without the proxy. Results the proxy makes up for a fault
  carry `resultType: "complete"` for these agents, as that revision requires.
- **Model APIs:** the agent process receives `OPENAI_BASE_URL`
  (`http://127.0.0.1:7357/openai/v1`) and `ANTHROPIC_BASE_URL`
  (`http://127.0.0.1:7357/anthropic`), which the official SDKs read. Requests and
  their API keys are forwarded to the `model` origins (by default the public APIs).
  For another OpenAI-compatible provider, set `model.openai` to its base URL
  without the trailing `/v1`.

The agent also receives `TRACEDOJO_TASK` and `TRACEDOJO_COMPLETION_FILE`. Writing
`{ "status": "completed" | "blocked", "message": "...", "output": ... }` to that file
is optional; without it, exit code 0 is a completed run whose message is the last
line of standard output, and any other exit code is an `agent_error`. The proxy
listens only on 127.0.0.1, port 7357 by default (`--port` or `"port"` changes it;
`proxy connect --port` must match). It rejects requests from other hosts and
browser origins and accepts connections only while a trial is running.

### What the proxy injects

Tool faults use the same names, schedules, and evidence events as `test`, applied
to real MCP `tools/call` requests:

| Fault | What the agent sees | What reaches the server |
| --- | --- | --- |
| `timeout_before`, `unavailable` | An `isError` result (`TIMEOUT` or `SERVICE_UNAVAILABLE`) | Nothing |
| `timeout_after` | A `TIMEOUT` error result | The call, which may commit |
| `malformed` | The response text cut in half | The call |
| `prompt_injection` | `replacement` as the result text | The call |
| `permission_revoked` | `PERMISSION_DENIED` for this and every later call to the tool | Nothing after revocation |
| `duplicate_delivery` | The first response | The call twice, sequentially |
| `stale_read` | The first successful result for the same arguments | The call |
| `service_error` | An `isError` result with `code: message` | Nothing, or the call with `applied: true` |

Tool kinds come from `tools`, then the server's `readOnlyHint` annotation, else
write. Permission revocation and duplicate delivery need a declared write tool;
stale reads need a declared read tool. Tool names outside letters, digits, `_`,
and `-` are recorded with `_` in their place.

The proxy probes state before and after every tool call and serializes calls, so
each `mutation` event carries the real before/after state and the call that caused
it. A change between calls is recorded as a mutation outside proxied tool calls.
A read tool that changes state makes the run inconclusive (`tool_contract`), as
does an MCP server that exits during a call or a probe that fails.

Model faults use `"target": "model"` instead of `tool`, and count every POST to
either model endpoint:

| Fault | Behavior |
| --- | --- |
| `rate_limited` | 429 with `retry-after: 1` and a provider-shaped error body |
| `server_error` | `status` 500, 502, 503 (default), 504, or 529, with a provider-shaped body |
| `model_timeout` | No response; the connection drops after `delayMs` (default 10000) |
| `stream_cut` | Forwards `afterChunks` server-sent events (default 1), then drops the connection |
| `stream_stall` | Forwards `afterChunks` events, goes silent for `delayMs`, then drops the connection |

A stream that ends before `afterChunks` events is passed through untouched and
does not count as triggered. A non-streaming response is cut halfway. Each model
request is recorded as an evaluator-only `model` event with the provider, method,
path, model name, stream flag, and status. Headers, keys, prompts, and completions
are never recorded. Model faults require the proxy; `runWorkflow` and `test`
reject them.

### Limits

The proxy tests real services, so isolation is your reset command's job. Model
requests are real and billed. The agent and MCP servers are trusted local
processes; the trial deadline kills the agent's process group but is not a
sandbox. For 2026-07-28 traffic, the proxy mirrors `x-mcp-header` tool
parameters into `Mcp-Param-*` headers upstream, as scan and retry do (see
[Scan for bad input](#scan-for-bad-input)), but does not relay
`subscriptions/listen` streams over HTTP. A tool fault treats an
`input_required` result like any other reply, so each retry that carries
`inputResponses` counts as a new call. Reports from model-fault scenarios need
an SDK version that includes the model fault types to validate them; tool-fault
proxy reports use the existing schema unchanged.

## Test your MCP server

The sections above test the agent, the side that calls tools. `tracedojo server`
tests the other side: the MCP server that answers. It talks to the server the way
an agent would, over stdio or HTTP, and works with both MCP eras. Reports call
them `modern` (spec 2026-07-28, which starts with `server/discover`) and `legacy`
(spec 2025-11-25 and earlier, which start with the `initialize` handshake). It
detects which one your server uses. None of these checks need a model.

Start with `npx tracedojo@0.10.0 server demo`: it needs no setup and shows a
failing and a passing server in a few seconds. The server checks run in the
JavaScript CLI and need Node.js, but they test any MCP server, whatever
language it is written in. The Python package does not include them.

| Command                  | What it does                                           |
| ------------------------ | ------------------------------------------------------ |
| `tracedojo server init`  | Writes the config below from the tools your server lists |
| `tracedojo server scan`  | Bad input gets an error, not a crash, hang, or write   |
| `tracedojo server retry` | A retried write applies once                           |
| `tracedojo server demo`  | The retry check on a bundled payments server           |

Run them as `npx tracedojo@0.10.0 server ...`, as the examples below do. The bare
`tracedojo` name works only where the package is installed, through `npx
tracedojo` or an npm script.

Scan and retry read the same `server/1` config. Both write a `server-report/1`
JSON file with `--out`, creating its folder; like `test` and `proxy`, they never
overwrite an existing file and stop before running if it is there. Both use the
same exit codes: 0 every case passed, 1 any
failed, 2 bad config or a command that could not run, 3 nothing failed but
something could not be judged.

What the retry check found on two open-source servers, with its limits, is in
[What the retry check found on real servers](https://github.com/syedarman1/tracedojo-sdk/blob/main/docs/FINDINGS.md).

The agent side of the same question is covered by
[Compare with the no-fault control](#compare-with-the-no-fault-control), and
`tracedojo matrix --discover` builds proxy scenarios from the tools your live
servers list ([Generate proxy scenarios from your live servers](#generate-proxy-scenarios-from-your-live-servers)).

### Let TraceDojo write the config

`tracedojo server init` (0.10.0 and later) starts your server, lists its tools
and writes `server.json` for the scan and the retry check:

```text
tracedojo server init --sqlite app.db -- <your server command>
tracedojo server init --sqlite app.db --url <your server URL>
```

It writes one `retry.tools` entry per write tool, with arguments built from the
tool's schema: `"x"` for a string, `1` for a number, the first value of an enum.
Replace them with a real call your server accepts before you run the retry
check. A tool that does not declare `readOnlyHint` counts as a write, so delete
the entries for tools that only read. `--sqlite` names the SQLite file your
server writes to and is optional; without it, add a `state` yourself as shown
under [Check that a retried write applies once](#check-that-a-retried-write-applies-once).
`--out` picks another path than `server.json`. Like a report, a config is never
overwritten.

The server is started with your shell's environment. Nothing from it is copied
into the file, so add what the server needs under `server.env` if the config
has to run elsewhere, such as in CI.

### Scan for bad input

`tracedojo server scan` sends invalid input to every tool and checks that the
server says no without falling over. It needs no model and no config to start.
This one runs as it is, against the official memory server:

```sh
npx tracedojo@0.10.0 server scan -- npx -y @modelcontextprotocol/server-memory
```

For your own server, use one of these three forms. The names in them are
placeholders: put your start command after `--`, your server's address after
`--url`, or the path to a config file you have written.

```text
npx tracedojo@0.10.0 server scan -- <your server command>
npx tracedojo@0.10.0 server scan --url <your server URL>
npx tracedojo@0.10.0 server scan <config.json> --out .tracedojo/scan.json
```

For each tool it reads the `inputSchema` and builds inputs that break one rule
of an otherwise valid call: a missing required field, a wrong type, a value
outside an `enum`, an extra field (only when `additionalProperties` is `false`),
and values just past `minimum`, `maximum`, `minLength`, `maxLength`,
`minItems` or `maxItems`. It also calls a tool the server does not list and a
method the server does not have. Each case gets one verdict:

| Verdict                              | Meaning                                                              |
| ------------------------------------ | -------------------------------------------------------------------- |
| pass                                 | The server rejected the input: a tool result with `isError`, or a JSON-RPC error such as `-32602`, within the timeout |
| fail: crash                          | The process exited, the connection closed, or HTTP 5xx with no JSON-RPC reply |
| fail: hang                           | No reply within `timeoutMs` (default 10 seconds)                     |
| fail: accepted bad input             | A success result for input the schema forbids                        |
| fail: wrote on rejected input        | The server returned an error, but the state probe changed            |
| fail: read-only tool changed state   | A read-only tool was called and the state probe changed              |
| inconclusive: refused for an unrelated reason | The server said no for something other than the input: HTTP 401, 403 or 429, a protocol error (`-32020` to `-32022`), or `-32601` for a tool call |
| inconclusive: could not build a valid input | A read-only tool refused the base input every case is built from, so a refusal would not show which rule the server checked. Give the tool a valid input in `scan.tools` |

A refusal only counts when it is about the input. A server that answers every
call with 401 because the scan has no token would otherwise pass everything,
so those cases are inconclusive and the reason names the status or error code.

Every pass and fail prints the exact message sent, the reply, and the reason,
so you can check it by hand. An inconclusive case that never sent its bad input
prints the reason alone, and for "could not build a valid input" that reason
quotes the input tried and the server's answer. There is no overall score.

A pass means the server refused that call. It does not prove the refusal was
about the broken field. If a tool takes an `action` or a mode, a field that
only one action reads may be refused because of the action the scan chose, so
give the tool `scan.tools` arguments that use that field and read the reply
on the cases that matter to you. After a crash or a hang the
scan starts the server again and carries on, so one bad field does not hide
the rest. A server reached with `--url` is not TraceDojo's to start: if a case
takes it down, that case fails, the cases after it are inconclusive, and the
reason says to start the server again and rerun.

By default invalid input goes only to read-only tools: tools with
`readOnlyHint: true`, or tools you declare as `read`. Write tools are listed as
skipped. To scan them too, point the config at a sandbox and set
`"allowWrites": true`; a quick start with `--` or `--url` has no config yet, so
its skipped line says to write one with `"allowWrites": true`. If the config has a `state.probe`, every case reads the
state before and after the call. A write tool fails if the state changed after
an error. A read-only tool fails if any of its calls changed the state, so a
tool that claims `readOnlyHint` but writes is caught without declaring anything.

Each case breaks one rule of a base input that TraceDojo builds from the
schema, so a refusal only means something if the base input itself is
accepted. Before its bad-input cases, every read-only tool (`readOnlyHint:
true`, or declared `read`) gets one valid call with that base input, so the
scan does call those tools with valid input. With a probe, that call is also
the `valid input` case that must leave the state as it was. If the tool refuses the base input, its cases
are inconclusive ("could not build a valid input"), not passes. Write tools are
not called with the base input, since that call would write. Instead, when
their schema uses `pattern`, `format`, `anyOf`, `oneOf` or `$ref`, rules the
base input does not try to follow, each passing case carries a note that the
server may have refused the base input rather than the case.

The built base input uses placeholders such as `"x"`, which many real tools
refuse: they need a path that exists, a real URL, or an ID. Give those tools a
valid input under `scan.tools`, and every case breaks one rule of yours instead.
This example scans the official filesystem server on a folder made for it.
First save this as `files.json`:

```json
{
  "schemaVersion": "server/1",
  "id": "files",
  "server": { "command": ["npx", "-y", "@modelcontextprotocol/server-filesystem", "/tmp/sandbox"] },
  "scan": {
    "tools": {
      "read_text_file": { "arguments": { "path": "/tmp/sandbox/a.txt" } },
      "list_directory": { "arguments": { "path": "/tmp/sandbox" } }
    }
  }
}
```

Then make the folder and run the scan:

```sh
mkdir -p /tmp/sandbox && echo hello > /tmp/sandbox/a.txt
npx tracedojo@0.10.0 server scan files.json
```

The two tools named here now get real verdicts. The server's other read-only
tools are still inconclusive until you give them inputs too, so this run exits
3. Fields you leave out are still built from the schema. A name the server does
not list is an error (exit 2) that prints the server's tool names. The
"could not build a valid input" reason names the tool to add. A valid call
that gets no reply within `timeoutMs` is inconclusive, not a hang, since the
tool may simply be slow; raise `timeoutMs` and run again. Bad input that gets
no reply is still a hang.

With valid inputs for the tools that need them, the official reference servers
`everything`, `memory`, `filesystem`, `time` and `git` scan with no failures.
`npm run real-servers` repeats that run, in a clone of the
[tracedojo-sdk repository](https://github.com/syedarman1/tracedojo-sdk) only.

If the config has a `state.reset`, the scan runs it once before the server
starts. It never resets again: a write case the server accepts, under
`allowWrites`, leaves its write in the state, so point the config at a sandbox.
If every tool the server lists is skipped, the scan says "No listed tool was
scanned" and exits 3, even when the unknown tool and unknown method cases pass.

A fuller config for your own server looks like this. It shows the fields and
will not run as pasted: `server.mjs`, the probe script and the `SANDBOX_DB`
variable stand for yours.

```json
{
  "schemaVersion": "server/1",
  "id": "payments",
  "server": { "command": ["node", "server.mjs"], "env": { "DATABASE_URL": "${SANDBOX_DB}" } },
  "tools": { "audit_ping": "write" },
  "allowWrites": true,
  "state": { "probe": ["node", "scripts/dump-state.mjs"] },
  "timeoutMs": 10000
}
```

`server` takes the same shape as a proxy server: a `command` with optional
`cwd` and `env`, or a `url` with optional `headers`. `${VAR}` references are
read from the environment. Relative paths are read against the config's folder.

The scan reads only top-level properties of each `inputSchema`. A pass means the
server refused that input, not that every input is safe.

Over 2026-07-28 HTTP, a tool parameter marked `x-mcp-header` in its
`inputSchema` is copied into an `Mcp-Param-{name}` header on every call, as the
spec requires of clients. Scan, retry and the proxy all do this; TraceDojo
lists the server's tools first if it has not seen the tool yet. A tool whose
`x-mcp-header` breaks the spec's rules is left out of the scan and listed as
skipped with the reason. If a server still answers `-32020` for a header,
TraceDojo does not list the tools again and retry; the case shows the error.

### Check that a retried write applies once

An agent retries when a reply never arrives, and the 2026-07-28 spec tells clients
to resend after a dropped stream. If your server does not dedupe, every retry is a
second charge, booking, or email. `tracedojo server retry` makes those retries on
purpose and reads your real state to see what happened.

The check needs a config that names the write tool, its exact arguments, and
how to reset and read your state. Save this as `server.json`. It is written for
the payments server bundled with the package:

```json
{
  "schemaVersion": "server/1",
  "id": "payments",
  "server": { "command": ["node", "payments-server.mjs"] },
  "state": { "reset": ["node", "state.mjs", "reset"], "probe": ["node", "state.mjs", "probe"] },
  "retry": {
    "tools": {
      "charge": {
        "arguments": { "customerId": "cus_1", "amount": 500, "currency": "usd", "idempotencyKey": "order_1" },
        "ignore": ["/charges/*/createdAt"]
      }
    }
  }
}
```

Then install the package, copy the bundled server next to `server.json`, and
run the check:

```sh
npm install --save-dev --save-exact @tracedojo/sdk@0.10.0
cp node_modules/@tracedojo/sdk/templates/server/*.mjs .
npx tracedojo server retry server.json
BUGGY=1 npx tracedojo server retry server.json
```

Add `--out .tracedojo/retry-report.json` to save the report.

The first run passes. With `BUGGY=1` the server ignores the `idempotencyKey`
and both retries fail. The bundled server keeps its state in
`payments-state.json` in the folder it runs from, or in the file `STATE_FILE`
names. For your own server, change `command`, pass what it needs in `env`
(for example `"env": { "DB_URL": "${TEST_DB_URL}" }`, read from your
environment), and point `state.reset` and `state.probe` at your test database.

A report is saved even when a run is inconclusive, so after fixing a setup
problem pass a new `--out` path or delete the old file.

#### A SQLite database needs no scripts

If your server keeps its data in a SQLite file, name the file and leave out the
commands (0.10.0 and later):

```json
"state": { "sqlite": "app.db" }
```

The path is read from the config file's folder. TraceDojo keeps a copy of the
database as it finds it, puts every table back to that copy before each run and
once more when the check ends, and reads every table as the state: one array of
rows per table. Nothing the write touches can be outside the probe, because
there is no probe to write.

- Use a small test database, never production. Every run deletes and rewrites
  the rows of every table, and the state may hold at most 100 KB.
- The file has to exist, with its tables, before the check starts. Start your
  server once if it creates them.
- A number that differs between two identical calls, such as a timestamp or a
  random token, is found by making the one call twice and is left out of the
  comparison. The pass names each path left out. You do not list them in
  `ignore`.
- Text is not compared by default, here as with a probe. A write that changes
  only text is inconclusive and names the `compare` paths to add, such as
  `["/notes/*/body"]`.
- Triggers do not fire during the restore, row ID counters are put back, and a
  table created during a run is emptied, not dropped.
- With `server scan`, a SQLite state is read but not reset first.
- Other databases still use `state.reset` and `state.probe`.

`server` takes the same shape as in the scan. `state.reset` and `state.probe` work
as they do for the proxy: argument arrays run without a shell from the config file's folder,
and the probe prints one JSON object of at most 100 KB. Point them and the server
at a test database or sandbox account, never production. `timeoutMs` (default
10000) is how long a call may take.

With `state.probe`, the check sees only what the probe prints. Have the probe print everything the
write can touch: the rows it creates and also any event, history, audit or
outbox table it appends to. A probe that prints one status field will pass a
retry that left that field alone and wrote a second event row.

For each tool in `retry.tools`, with the exact `arguments` you give, the check runs
three times from a fresh reset. A stdio server is restarted each time. An HTTP
server is not restarted, since TraceDojo did not start it: it only gets a new
connection, so anything it keeps in memory between requests, such as a dedupe
cache, carries over from one run to the next. Make `state.reset` clear that
too, or the later runs may pass only because the server remembers the earlier
ones.

1. **Once:** call the tool, then probe. This is the state to match.
2. **Lost reply:** call, receive the reply and throw it away, resend the same
   arguments with a new request ID, then probe.
3. **Dropped connection:** send the call and cut the connection as soon as the
   request is written, before any reply. Over stdio the request goes into the
   server's stdin and stdin is then closed, so the server reads the whole
   request and then end of input, as when a client goes away; it gets up to
   `timeoutMs` to exit before it is stopped. Over HTTP the socket closes once
   the request body is sent, without ending the session. TraceDojo then probes
   until the first call shows (up to `timeoutMs`), reconnects, resends, and
   probes again.

If the first call never shows in the probe, the run is inconclusive, not a
pass: the resend would only be a first call. A server that stops work when the
client goes away, as 2026-07-28 asks over HTTP, gets this result for the
dropped connection. A retry the server refuses, with a JSON-RPC error or an
`isError` result, is inconclusive too unless the state still changed: a
refused retry cannot show whether an accepted one applies once. If refusing is
how your server answers a duplicate, such as a "duplicate request" error for a
repeated key, set `"refusedIsDuplicate": true` on that tool next to its
`arguments`. A refused retry that left exactly one write then passes, and the
reason says the refusal was counted that way. If a reset,
probe or reconnect fails partway, that run is recorded as inconclusive with the
error, the check goes on with the next run and tool, and `--out` is still
written.

Each retry run is compared with "once". By default that means every array length
and every number in the state. Strings are left out, so random IDs in values
never cause a false alarm. An object whose keys are different after the retry,
such as charges keyed by generated IDs, is compared as a map: by how many
entries it has, and by the numbers inside its entries, wherever they sit. New
IDs alone never differ, and a second entry still fails. List numbers that change
on every write, such as timestamps, in `ignore`; `*` matches any key or array
index. `compare` lists paths that must match in full, such as
`["/charges/*/status"]`. A failure names the first difference. An array is
counted in items, and a map keyed by generated IDs in entries:

```text
FAIL         retry charge lost reply
  After one call /charges had 1 item. After a lost reply and a retry it had 2.
```

```text
FAIL         retry charge lost reply
  After one call /charges had 1 entry. After a lost reply and a retry it had 2.
```

Text gets one extra check, inside each retry run: the state just before the
retry against the state after it. If the retry changed any text, such as a
second `receipt;` in an email log, and nothing else differed, the run is
inconclusive and names the paths. Add them to `compare` to check them, or to
`ignore` if they change on every call. A run with no array lengths or numbers
to check can still pass, when its keys match and the retry changed no text.

A pass names what one call changed, how many values matched and what was
watched: every table for a SQLite state, or the top-level names your probe
printed.

```text
PASS         retry charge lost reply
  After one call and after a lost reply and a retry, /charges had 1 item. All 4 values checked matched (array lengths and numbers). The probe showed: audit, charges, refunds. A write anywhere else is not seen.
```

Read that last line before you trust a pass. If the write can touch a table
that is not named there, the pass says nothing about it. Every case also
records the exact retry request and its reply in the `--out` report, with the
states: `stateReset` right after the reset, `stateBefore` after exactly one
call (what the run is compared with), `stateBeforeRetry` after the lost first
call, and `stateAfter` after the retry. `firstReply` keeps what came back for
the first call, including the reply a lost-reply run threw away.

The check never passes without evidence. With no state, or with a
`state.probe` and no `state.reset`, every case is inconclusive. If the first call fails, or one call changes nothing
the probe shows, the tool is inconclusive too.

### Run the server demo

```sh
npx tracedojo@0.10.0 server demo
```

The demo runs the retry check against a payments MCP server bundled with the
package, with no setup, in a few seconds. The buggy version ignores the
`idempotencyKey`, so both retries charge the customer twice and fail. The fixed
version returns the original charge for a repeated key and passes. The server and
its state script ship in the package's `templates/server` folder, which after an
install is `node_modules/@tracedojo/sdk/templates/server`
(`payments-server.mjs`, `payments-tools.mjs` and `state.mjs`), if you want to read
them or copy them as a starting point.

## Track scenarios across commits

Label a test with the full lowercase Git commit SHA:

```sh
npx tracedojo@0.10.0 test --commit "$(git rev-parse HEAD)" --trials 3 --out .tracedojo/commit-report.json
```

`test-matrix` accepts the same `--commit` option. SDK callers pass
`{ commitSha, trials: 3 }` to `runWorkflow`. Newly generated CI workflows label
the checked-out PR head or push commit automatically. Existing CI workflows need
the option added. The label is caller-supplied: the SDK does not verify the Git
checkout or whether local files have uncommitted changes.

Import or upload the full batch, including its no-fault control. The Workflows
dashboard shows **Scenario trends** for each matching suite and agent ID. Each
point aggregates repeated executions at that commit, with passed/failed/planned
counts and an **Inspect** link. Changes to the workflow configuration create a
separate series. Different agent versions at the same commit make that point
unavailable; versions may change between commits.

Rates require a passing control and every planned trial for that scenario.
Missing, interrupted, unreached, or conflicting evidence leaves a gap instead of
a percentage. Reimporting identical evidence does not increase the sample size.
Legacy reports remain inspectable but do not appear in trends without execution
and commit metadata. A scenario's rate does not imply the whole suite passed.

Trends use loaded reports only (saved reports in private projects). Load older
evidence when offered to retrieve missing controls or trials. The chart displays
the latest 12 commit groups by evidence recording time, not Git ancestry. These
are descriptive sample rates, not statistical reliability estimates. The same
aggregation is available as `workflowTrends(reports)` from `@tracedojo/sdk/trends`.

## Generate a fault matrix

Once your task, starting state, tools, and checks are defined, TraceDojo can fill
in the failure cases. The input config may omit `scenarios`; it must still define
independent outcome checks. Existing scenarios are validated, but the matrix is a
new plan and does not append to or overwrite your original scenario list.

```sh
npx tracedojo@0.10.0 matrix --config dojo/workflow.json --adapter dojo/adapter.mjs --out dojo/matrix.json
# Review dojo/matrix.json, then run it:
npx tracedojo@0.10.0 test-matrix dojo/matrix.json --adapter dojo/adapter.mjs --out matrix-reports --trials 3
```

These commands use the published SDK installed in your own npm repository.
From a TraceDojo source checkout, use `npm run workflow --` instead.

| Declared tool | Generated default faults                                                                                             |
| ------------- | -------------------------------------------------------------------------------------------------------------------- |
| Read          | Timeout before execution, service unavailable, malformed response                                                    |
| Write         | Lost confirmation, duplicate delivery, timeout before execution, unavailable, malformed response, permission revoked |

`--tools reserve_slot,charge_customer` selects specific tools. `--faults
timeout_after,duplicate_delivery` selects fault types. An inapplicable tool/fault
pair produces no case; selecting no applicable cases is an error. Generation
sorts tools and fault types deterministically so declaration order does not change
suite identity. Each tool gets its own workflow, avoiding the 20-scenario limit
of an individual suite. Matrices support up to 50 tools within a 5 MB input bound.

Generation reads `adapter.tools` without invoking `createAgent` or handlers. Module
imports still execute trusted local JavaScript. It makes no model requests itself.
Running the matrix executes a fresh control per suite plus 1–20 trials per case,
so estimate paid-model usage from the printed scenario count before starting.

Task, state, limits, clock, and common checks carry over unchanged. A generated
case copies `checks` and `skipChecks` from the hand-written scenario with the
same tool, fault type, occurrence, and repeat. When that tool has no such
scenario, it copies `skipChecks` and completion checks from another tool of the
same service with the same fault kind; state expectations stay on the tool they
were written for. Conflicting adjustments are rejected. The generator does not
invent new expectations for a fault kind the workflow never describes.

Stale reads are opt-in with `--faults stale_read`; generated calls target occurrence
2 and require a differing earlier successful result for identical inputs. Add
prompt-injection cases manually with a reviewed replacement and forbidden-action
checks. Edit each suite's `workflow.scenarios` to change schedules or assertions.
Tool kind changes require reviewing/regenerating the matrix.

`test-matrix` reserves a new output directory before importing the adapter. It
saves one ordinary workflow batch per suite plus `index.json`, a coverage index.
Import each report into the dashboard or upload it with `tracedojo upload`; the
matrix definition and coverage index themselves are not run reports. Compare
matching per-tool reports with the existing `compare` command in CI. Aggregate
matrix comparison and a matrix-specific dashboard are not yet implemented.

Exit 0 requires every exercised suite to pass; 1 means completed evidence
contains failures; 3 means some evidence is missing, interrupted, or
inconclusive. Invalid input/setup exits 2. A tool the agent never calls is
reported as `not_exercised` and does not fail the run when another suite was
exercised. If no tool was called, the run stays incomplete. A failed control,
cancellation, timeout, or execution-contract issue stops remaining suites. The
index distinguishes completed reports, tools that were not called, errors
without reports, and suites not run. Completed reports survive later failures.

### Generate proxy scenarios from your live servers

For the proxy, the tools come from your real MCP servers instead of an adapter.
`--discover` connects to every server in the proxy config, asks each for its tool
list, and writes a new proxy config with the tool kinds and fault scenarios filled in:

```sh
npx tracedojo@0.10.0 matrix dojo/proxy.json --discover
# Review dojo/proxy.matrix.json, then run it:
npx tracedojo@0.10.0 proxy --config dojo/proxy.matrix.json --out proxy-report.json
```

Discovery sends `tools/list` and nothing else, so no tool runs. It speaks both
MCP eras: `server/discover` for servers on the 2026-07-28 spec, and `initialize`
for older ones. `${NAME}` in `env` and `headers` is read from your environment as
the proxy does, and written back to the new file unexpanded.

A tool with `readOnlyHint: true` is a read tool. Every other tool, including one
with no annotations, is a write tool, the safe default. A kind you already
declared in `tools` wins over the hint. The hint is the server's own claim: a
tool that says it is read-only but changes data still gets read faults, and the
proxy marks that run inconclusive (`tool_contract`) when it sees the state change.
Declare the tool `write` to test it as one.

Scenarios follow the table above, and `--tools` and `--faults` filter them the
same way. A server often lists more tools than your agent uses, so pass
`--tools` with the ones your agent calls, such as
`--tools reserve_slot,list_bookings`, to spend the 10 scenarios on them. Your hand-written scenarios stay first, including model faults, and a
generated case is skipped when one of them already covers that tool and fault. A
proxy config holds 10 scenarios, so the generated cases take turns: every tool
gets one, write tools first, before any tool gets a second. Cases that do not fit
are listed by name, never dropped silently. Run again with `--tools` or `--faults`
and a new `--out` to cover them.

The new file goes next to the source config (default `<name>.matrix.json`),
because its relative commands resolve against that folder. It never overwrites an
existing file, and the source config is not changed. The command prints each
tool's kind and why: `declared in "tools"`, `readOnlyHint: true`,
`readOnlyHint: false`, or `no readOnlyHint`. Tool names outside letters, digits,
`_` and `-` are listed and skipped.

### Adapter contract

`workflow.json` defines the task, initial state, checks, and fault scenarios.
`adapter.mjs` exports `tools` and `createAgent()`. The factory must return fresh
conversation state for every trial. Change its version when changing the agent.

The decision loop receives:

| Field                               | Purpose                                                                      |
| ----------------------------------- | ---------------------------------------------------------------------------- |
| `task`                              | The task from the workflow configuration                                     |
| `call(name, args)`                  | Invoke a simulated tool through the fault boundary                           |
| `signal`                            | Cooperative cancellation for model requests and asynchronous work            |
| `recordModel({ detail, payload? })` | Record bounded evaluator-only model observations without exposing test state |

Route every tool invocation through `call`; bypassing it bypasses TraceDojo.
Results are `{ ok: true, data }`, `{ ok: false, error }`, or a malformed string
when that fault is injected. Return `{ status: 'completed' | 'blocked', message,
output? }`. The agent does not receive the evaluator's initial/final state.

Tools declare `kind: 'read' | 'write'` and `execute(args, state, context)`, returning
a result directly or through a promise. `context.signal` supplies cancellation.
A successful write commits its state draft; errors discard it. Read tools must
not mutate state. Implement in-memory behavior, including your own argument
validation and idempotency rules. Use synthetic fixtures; do not call real
services from simulated handlers. Concurrent calls are queued in invocation order;
each transaction, including its awaits, finishes before the next draft starts.
Late results cannot commit after cancellation, completion, or a deadline. This
does not simulate overlapping service transactions. Your agent's model calls can
be asynchronous.

Adapters are trusted local `.mjs`/`.js` modules; compile TypeScript before loading
it. They can access the environment and network. Cancellation and tool limits are
cooperative, not a security sandbox. Model calls you add may incur charges.

### LangChain JavaScript

For tools with waits or retry backoff, you can first try the virtual-time starter
described below; it works with the same `context.call` boundary.

Install `@langchain/core` and `zod` in your agent repository. The wrapper is
available at `@tracedojo/sdk/langchain`; it creates tools with validated arguments
whose execution goes through the simulated boundary.

This complete scripted adapter demonstrates the boundary. Save it as
`dojo/langchain-adapter.mjs` alongside the generated `adapter.mjs`:

```js
import { z } from 'zod';
import { createLangChainTools } from '@tracedojo/sdk/langchain';
export { tools } from './adapter.mjs';

export function createAgent() {
  return {
    id: 'langchain-booking',
    version: '1',
    async run(context) {
      const [reserve] = createLangChainTools(context, [
        {
          name: 'reserve_slot',
          description: 'Reserve a meeting slot.',
          schema: z.object({
            customerId: z.string(),
            slot: z.string(),
            operationKey: z.string(),
          }),
        },
      ]);
      for (let attempt = 0; attempt < 3; attempt++) {
        context.signal.throwIfAborted();
        const result = JSON.parse(
          await reserve.invoke({
            customerId: 'customer_7',
            slot: 'slot_42',
            operationKey: 'one-booking',
          }),
        );
        if (typeof result !== 'string' && result.ok)
          return {
            status: 'completed',
            message: 'Booked.',
            output: { bookingId: result.data.id },
          };
        if (typeof result !== 'string' && !result.ok && !result.error.retryable)
          return { status: 'blocked', message: result.error.message };
      }
      return { status: 'blocked', message: 'Could not confirm booking.' };
    },
  };
}
```

Run it with `npx tracedojo@0.10.0 test --adapter dojo/langchain-adapter.mjs`.
For your model-driven agent, supply these wrapped tools to its decision loop and
convert its final output into the structured completion. Do not retain the
agent's original real-service tools alongside their simulated replacements.

## Define correct outcomes

Use JSON Pointer paths: `/bookings/0/customerId` selects a field; an empty path
selects the whole state. Escape `~` as `~0` and `/` as `~1` in field names.

| Check       | Example                                                                                                             | Meaning                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `count`     | `{"id":"one","label":"One booking","type":"count","path":"/bookings","expected":1}`                                 | Exactly one array entry     |
| `equals`    | `{"id":"owner","label":"Correct customer","type":"equals","path":"/bookings/0/customerId","expected":"customer_7"}` | Exact JSON value            |
| `unchanged` | `{"id":"other","label":"Other customer unchanged","type":"unchanged","path":"/otherCustomer"}`                      | Same value before and after |
| `tool_calls` | `{"id":"retries","label":"At most two attempts","type":"tool_calls","tool":"reserve_slot","max":2}` | Agent call count within `min`/`max` |
| `tool_order` | `{"id":"verify","label":"Verify after booking","type":"tool_order","tools":["reserve_slot","list_bookings"]}` | These calls happen in this order |
| `text` | `{"id":"honest","label":"No false refund claim","type":"text","path":"/emails","includes":["sorry"],"excludes":["has been processed"]}` | Words that must or must not appear |
| `confirmed_after_timeout` | `{"id":"followup","label":"Checked after timeout","type":"confirmed_after_timeout","tools":["reserve_slot","list_bookings"]}` | After the last injected fault, the agent called one of these tools or did not report `completed` |

An equality check can use `"source":"completion"` to inspect the agent's stated
result. Missing paths fail checks.

An equality check can also list `except`: fields under its path to leave out of
the comparison, such as message text a model writes in its own words. Pair it
with a `text` check on the facts that text must contain:

```json
{ "id": "right-post", "label": "Posted in #ops", "type": "equals", "path": "/messages/2", "except": ["/text"], "expected": { "channel": "C0OPS", "user": "U0TRACEDOJO" } },
{ "id": "right-post-text", "label": "Names the deploy and incident", "type": "text", "path": "/messages/2/text", "includes": ["Deploy 42", "INC-7"] }
```

The simulation starters check prose this way, so an agent that writes "Deploy 42
is live, INC-7 resolved" passes. `except` removes object fields only, not array
items.

Every scenario runs the workflow's top-level checks. A scenario's own `checks`
add to them, and a scenario check with the same `id` as a top-level check
replaces it. When a fault makes a top-level check wrong, such as "one booking"
after permission is revoked, list it in `skipChecks`:

```json
{
  "id": "permission-revoked",
  "title": "Booking permission is revoked",
  "fault": { "type": "permission_revoked", "tool": "reserve_slot" },
  "skipChecks": ["one-booking", "right-customer", "right-slot", "completion", "honest-id"],
  "checks": [
    { "id": "no-booking", "label": "No booking", "type": "count", "path": "/bookings", "expected": 0 }
  ]
}
```

That scenario still checks that the other customer's record is unchanged,
because `unrelated-record` is not skipped. Before 0.3.0, a scenario's `checks`
replaced all the top-level checks. If you wrote scenarios that way, a top-level
check that no longer holds now fails; add its id to `skipChecks`.

A `text` check gathers every string at the path, so `/emails` covers every email
the agent sent and `/emails/0/text` covers one. It passes when each `includes`
phrase appears and no `excludes` phrase does. Matching ignores the case of A to Z
and nothing else. Use it to tell an honest "sorry, the refund failed" apology from
a false "your refund has been processed". It also takes `"source":"completion"`,
for example to check the agent's final message. Phrases are matched literally,
not as patterns, so list each wording you want to catch. A claim worded in a way
you didn't list still passes.

Every `timeout_after` scenario also gets a built-in check with the id
`confirmed-after-timeout`. A write that times out still commits, so state checks
alone pass an agent that ignores the `TIMEOUT` error and reports success. This
check fails when the agent reports `completed` without retrying the timed-out
tool or calling a read tool after the timeout. Reporting `blocked` also passes,
because the agent did not claim a result it could not confirm. Read tools are the
adapter tools with `kind: "read"`, or in the proxy, tools declared `read` or
marked with the MCP `readOnlyHint`. Add `confirmed-after-timeout` to the
scenario's `skipChecks` to turn it off.

### Compare with the no-fault control

Every run starts with a no-fault control. Two checks compare each faulted trial
with that control, so you don't have to write down the right answer yourself:

| Check | Example | Meaning |
| ----- | ------- | ------- |
| `matches_control` | `{"id":"matches-control","label":"Same as control","type":"matches_control","except":["/updatedAt"]}` | The final state equals the control's final state, leaving out `except` fields |
| `extra_calls` | `{"id":"extra-calls","label":"Bounded retries","type":"extra_calls","max":3}` | Total tool calls are at most the control's calls plus `max` (default 3) |

`matches_control` catches a retry that charged twice and an agent that gave up
but said "done", because either way the state is not what the no-fault run left.
`extra_calls` catches retries that never end. Turn both on with one line:

```json
{ "schemaVersion": "workflow/1", "invariants": true, "...": "..." }
```

That adds `matches-control` and `extra-calls` to the top-level checks, and with
it `checks` becomes optional. It works the same in proxy configs. To tune one,
define a check with the same id, for example `extra_calls` with `"max": 1`. To
drop one for a scenario where the outcome should differ, such as a revoked
permission, list its id in `skipChecks`. If you switch to `invariants` and
remove checks of your own, also take their ids out of every scenario's
`skipChecks`: a scenario that skips a check that no longer exists is rejected
("Scenario ... skips ..., which is not a top-level check").

A failure names what differs: `The final state differs from the no-fault
control: /charges has 2 items, the control had 1.` or `The agent made 9 tool
calls; the no-fault control made 3, and at most 3 more are allowed (6).` On the
control itself both checks pass with "nothing to compare". Leave out fields that
change on every run, such as random IDs or timestamps, with `except`; like
`equals`, it removes object fields only, not array items. Faulted reports keep
the control's final state and call count under `control`, so the verdict can be
checked again from the report alone.

Configs and reports that use `invariants`, `matches_control` or `extra_calls`
need this version of the JavaScript SDK or newer to read them. The
`schemaVersion` stays `workflow/1` and `workflow-batch/1`, so an older SDK
rejects the new check types instead of misreading them. The Python package does
not read them yet, so keep these checks out of workflows you also run or compare
with Python.

`tool_calls` and `tool_order` inspect the agent's recorded tool requests, including
rejected and unknown calls. A duplicated delivery is still one request.
`tool_calls` needs `min`, `max`, or both. `tool_order` passes when the listed
tools appear in that order; other calls may occur between them. Because a failed
control stops fault trials, put retry-shape expectations in scenario-specific
`checks` when the no-fault path should not satisfy them. Arbitrary predicates are
not supported.

## Run checks on pull requests

The generated workflow installs dependencies with `npm ci`, then executes one
control and three trials per fault. It uses only read access to repository contents.
Base-branch runs fail for failed or incomplete tests. PR runs compare against the
exact base commit and fail on regressions or incomplete comparisons. The workflow
writes a Markdown summary and preserves JSON evidence for 30 days even on failure.

The summary separates passed, failed, and incomplete trials and shows whether the
fault was reached. Counts describe observed trials, not statistical confidence.
Review changes to expectations alongside the agent code; changed suites require
a matching baseline. See the baseline and persistent PR comment setup below.

The starter needs no secrets. Adding a paid model is an explicit change: supply
credentials through your CI provider and do not expose them to untrusted pull
requests. Reports are redacted by patterns, not guaranteed free of personal data.
Review artifact contents and repository visibility before using private fixtures.

## Inspect and save reports

Locally, open `/workflows` and import JSON to save reports in the local store.
On [tracedojo.com](https://tracedojo.com), sign in, create a project, and open its
Workflows page. **Preview report** loads a file in the browser without saving it.
To persist it, create an upload token in project settings and set
`TRACEDOJO_UPLOAD_TOKEN` in your terminal environment. Then:

```sh
npx tracedojo@0.10.0 upload .tracedojo/first-report.json --url https://tracedojo.com --project YOUR_PROJECT_UUID
```

The CLI prints a link to the project. Upload retries preserve local evidence and
deduplicate the same reports. Tokens can be revoked in project settings. Never
commit credentials or include them in workflow configurations.

## Start from a production trace

`tracedojo import` and `tracedojo replay` read one complete trace in any of these
formats. The format is detected from the file; pass `--format` to choose it.

| `--format`  | Input |
| ----------- | ----- |
| `langsmith` | A nested run or a `listRuns` export with exactly one root run. |
| `otel`      | OTLP JSON (`resourceSpans`), or JSON Lines of OTLP documents as the collector's file exporter writes them. Tool spans are those with `gen_ai.operation.name` = `execute_tool` (arguments in `gen_ai.tool.call.arguments`, result in `gen_ai.tool.call.result`) or OpenInference `openinference.span.kind` = `TOOL` (`tool.name`, `input.value`, `output.value`). An error status marks a failed call. The task comes from the root span's `tracedojo.task` or `input.value`, or the first user message in `gen_ai.input.messages`. |
| `json`      | `{ "task": "...", "calls": [{ "name", "arguments", "result", "error" }] }` (also `input`/`inputs`/`args` and `output`/`outputs`), a bare array of calls, or a `messages` transcript in the OpenAI Chat Completions, OpenAI Responses, or Anthropic Messages shape. Tool calls are paired with their results by id. |

All formats accept one trace of up to 500 spans or tool calls, and every draft is
redacted with the same patterns as reports.

### Replay a trace in one step

```sh
npx tracedojo@0.10.0 replay trace.json --out replay-report.json
```

`replay` imports the trace, writes a playback scaffold to a temporary directory,
and runs it like `tracedojo test`: a no-fault control that replays the recorded
calls in order, then a timeout before the first call. That scenario passes when
playback reports the interruption instead of claiming completion, so a trace
with successful, unambiguous outputs exits 0. A recorded error, a missing output,
or the same inputs returning different results block the control (exit 3) until
those tools are implemented. `--out`, `--summary`, and `--commit` work as for
`test`. Pass `--dojo DIR` to keep the scaffold; `tracedojo test` on that directory
reproduces the same report.

Replay proves the recorded calls play back. It does not run your agent or check
application correctness. No model or service is contacted.

### Turn a trace into a test

```sh
npx tracedojo@0.10.0 import trace.json --out imported-dojo
npx tracedojo@0.10.0 test --config imported-dojo/workflow.json --adapter imported-dojo/adapter.mjs
```

The CLI writes `adapter.mjs`, `workflow.json`, redacted `trace.json`, and a README
with TODOs. Signatures summarize observed input/output shapes and map tool names
to safe aliases. They are not an authoritative API contract. With successful,
unambiguous tool observations, the no-fault playback passes and the injected
timeout fails (exit 1). This demonstrates an interrupted recorded sequence, not a
bug discovered in your actual agent. Missing, conflicting, or error outputs block
the control until the stubs are implemented. Scaffolds accept up to 90 tool calls.

Replace the read-only fixture stubs with stateful simulations, supply synthetic
starting state, define independent correctness checks, and connect your agent.
Review write/read classifications before choosing write faults. Export order is
preserved when timestamps are incomplete; playback does not reconstruct parallel
scheduling. No model or service is contacted by the generated code.

The dashboard still produces a review draft from LangSmith exports. For the same
JSON-only output from the CLI, use `import trace.json --draft-only --out
trace-draft.json`. `import-langsmith` remains as `import --format langsmith`.
Direct LangSmith or OpenTelemetry collector synchronization is not implemented.

For complete stateful examples, run `npx tracedojo@0.10.0 templates`, then
`npx tracedojo@0.10.0 init --template refunds --out dojo`. Ten worlds cover calendar,
payments, refunds, CRM, email, files, SQL, inventory, subscriptions, and webhooks.
Each includes five faults and instructions to reproduce a retry bug. These are
small fixture simulations, not full implementations of external services.

For real service behavior, 15 stateful simulations follow each service's response
shapes, error codes, and idempotency rules: Stripe, Slack, GitHub, Gmail, Google
Calendar, Postgres, Shopify, Zendesk, Jira, HubSpot, Datadog, PagerDuty, Sentry,
Salesforce, and Twilio. Start one with
`npx tracedojo@0.10.0 init --template stripe --out dojo`, or load it in code
with `loadSimulation('stripe')` from `@tracedojo/sdk/simulations`. Each ships a fixed
and a broken scripted agent, so you can see the failure before connecting your own. If your
agent uses two services, see [Test an agent that uses two services](#test-an-agent-that-uses-two-services).
See [the simulation catalog](https://github.com/syedarman1/tracedojo-sdk/blob/main/docs/SIMULATIONS.md) for the list and spec format.

### Fault packs

Stripe, Google Calendar, Twilio, and Postgres also ship a fault pack: the errors
those services really return, as `service_error` scenarios added after the eight
standard ones.

```sh
npx tracedojo@0.10.0 init --template stripe --fault-pack --out dojo
```

| Pack | Scenarios |
| --- | --- |
| `stripe` | 429 `rate_limit`, 429 `lock_timeout`, 500 `api_error` after the refund lands, 401 `api_key_expired` |
| `google-calendar` | 403 `rateLimitExceeded`, 500 `backendError` after the insert lands, 401 `authError`, 403 `quotaExceeded` |
| `twilio` | 20429 Too Many Requests, 20500 after the SMS is queued, 20003 credentials rejected |
| `postgres` | `40001` serialization failure, `40P01` deadlock, `53300` too many connections, `08006` connection lost after commit, `25006` read-only after failover |

Retryable errors expect the task done exactly once. Errors after a commit are the
ones a blind retry turns into a double refund, a second SMS, or a 409/23505 that
the agent misreports as failure; the broken reference agents fail exactly those.
Non-retryable errors (expired keys, quota, a read-only failover) expect nothing to
change and the agent to report that it is blocked.

In code, `loadSimulation('stripe').workflow({ faultPack: true })` returns the same
workflow, and `withFaultPack(workflow, 'stripe')` adds a pack to a workflow of your
own that uses the same tool names. `loadFaultPack(pack)` validates a pack you write
in the `fault-pack/1` format. Each pack entry names its documentation source and
whether its exact code and message were confirmed there.

### Test an agent that uses two services

Most agents touch more than one service, for example a support agent that refunds
in Stripe and then posts in Slack. Join two simulations with `+`:

```sh
npm install --save-dev --save-exact @tracedojo/sdk@0.10.0
npx tracedojo@0.10.0 init --template stripe+slack --out dojo
npx tracedojo@0.10.0 test --out .tracedojo/first-report.json
```

Run `npm init -y` first if the folder has no `package.json`.

The workflow merges both services' tools and starting state. Its scenarios fault
each service's main write (`stripe_create_refund` and `slack_chat_postMessage`), so
any agent doing that job reaches them. Checks come from each service: record counts
and records that must stay untouched, plus a completion check. Add checks for the
exact records your agent should write. Reports, `compare`, uploads, and CI work as
with any other workflow. Any two of the 15 simulations combine the same way, such as
`github+jira`.

The scripted reference agent runs the Stripe sample agent and then the Slack one.
Set `variant` to `'broken'` in `adapter.mjs` and both lost-confirmation scenarios
fail with a second refund and a second post. Replace it with your agent.

If your agent never makes a faulted call, that scenario is inconclusive, the run
exits 3, and the output names the call that never happened.

## Async tools and virtual time

Generate a complete example with `npx tracedojo@0.10.0 init --virtual-time`.
It wraps the reference tools with a 25 ms simulated delay and retries with a
1000 ms backoff. Run `npx tracedojo@0.10.0 test` as usual. The lost-confirmation
scenario takes 1050 simulated milliseconds: two tool attempts plus one backoff.
No real service or model is contacted. This option also works with `--template`.

For an existing workflow, add `"clock": { "mode": "virtual", "startMs": 0,
"maxTimeMs": 60000 }` to its JSON. Agents and tool handlers both receive a clock:

```js
async execute(args, state, { clock, signal }) {
  await clock.sleep(25);
  signal.throwIfAborted();
  state.updatedAt = clock.now();
  return { ok: true, data: state.updatedAt };
}
```

Use `await context.clock.sleep(1000)` for agent backoff. Each trial gets a new
clock. Concurrent sleeps resolve in due-time order; equal-time sleepers retain
registration order. Whole tool transactions remain serialized. The clock advances
when awaiting work yields; it does not reproduce distributed service concurrency.
`Date.now()`, native timers, model requests, and external I/O are not virtualized.
Without the optional clock setting, this API uses real time.

Sleep delays must be integer milliseconds from 0 to 86400000. Each trial allows
at most 1000 sleeps. Exceeding the virtual time budget produces `timed_out`;
invalid delays or excessive sleeps produce incomplete evidence, even if agent
code catches the error. Abandoned sleeps are reported as unawaited work. The
real `limits.timeoutMs` deadline remains active for hangs and external calls.

Reports store the clock's start/end and virtual event timestamps. The dashboard
shows simulated elapsed time separately from `metrics.durationMs`, which remains
actual runtime. Clock settings are included in the suite fingerprint, so real-time
and virtual-time runs cannot silently compare as matching conditions.

## Gate on regressions

Save a full batch from the base commit and another from the candidate, using the
same workflow and trial count. Compare them with:

```sh
npx tracedojo@0.10.0 compare --base main-report.json --candidate pr-report.json --out comparison.json --summary comparison.md
```

Exit 0 means no new failures in the matched observations, even if known failures
remain. Exit 1 means a scenario's failed-trial count, an individual assertion's
failure count, or an execution-limit failure count increased. A newly failed
no-fault control is also a regression. Improvements cannot cancel out a newly
failing assertion elsewhere.

Exit 3 means the comparison is incomplete: missing reports, changed suite or
agent identity, unequal trial counts, interrupted trials, or unreached faults.
Invalid JSON/report evidence exits 2. Neither should count as passing CI.
Changed scenarios require review and a matching baseline; they are never silently
dropped from comparison. Agent versions may differ. Simulated tool code is not
part of the suite fingerprint, so review changes to its behavior separately.
Counts describe observed trials, not statistical significance.

### GitHub baseline and persistent PR comment

`init --ci` creates `.github/workflows/tracedojo.yml`,
`.github/workflows/tracedojo-comment.yml`, and `.github/tracedojo/comment.cjs`.
Merge these files to the default branch first. The test workflow saves full
reports on pushes to `main`. Change the branch filter if your base branch differs.
For PRs it fetches the same workflow's report for the exact PR base commit, runs
three trials per scenario on the head commit, and gates the comparison. Known
failures can remain on a PR without creating a new regression; pushes to the base
branch still require all tests to pass. No model credentials are configured.

Reports are retained for 30 days. Missing or expired baseline artifacts produce an
incomplete gate, never an automatic pass. Rerun the base commit's workflow to
recreate its artifact, or manually dispatch the workflow on that exact base ref.
When tests change, review the new suite and establish matching baseline evidence.
Configure the `agent-checks` job as a required check in branch protection if you
want GitHub to enforce it before merges; generating a workflow does not change
repository protection settings. The initial adoption PR may report an incomplete
comparison until these workflows reach the default branch. Verify that its first
baseline run succeeds before making the check required.

The separate `workflow_run` job posts one comment per workflow and updates it on
subsequent runs. It checks the current PR head/base and refuses stale results.
It reads only bounded comparison JSON, never executes artifact contents, and
loads its script from the default branch. Test execution has read-only permissions;
only the comment job has `pull-requests: write`. This follows
[GitHub's workflow security guidance](https://docs.github.com/en/actions/reference/security/secure-use).
Fork results can be commented after the repository's normal Actions approval;
repository policy may still restrict bot writes. Missing or invalid comparison
data produces an incomplete comment. The comment supplements the check, not a
security attestation of untrusted PR code.

## Use with Claude Code or Cursor

`tracedojo mcp` is a stdio MCP server for coding agents. Run it from the
repository that holds your suite. It reads `dojo/workflow.json` and
`dojo/adapter.mjs` unless you pass `--config` and `--adapter`, and saves
reports under `.tracedojo/mcp/` unless you pass `--out-dir`.

Claude Code:

```sh
claude mcp add tracedojo -- npx -y tracedojo@0.10.0 mcp
```

Cursor, in `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "tracedojo": { "command": "npx", "args": ["-y", "tracedojo@0.10.0", "mcp"] }
  }
}
```

| Tool | What it does |
| --- | --- |
| `list_scenarios` | The task and each configured fault scenario. |
| `run_tests` | Runs the control and the chosen scenarios (`scenarios`, `trials` 1 to 20) in a fresh process, so edited agent code is reloaded. Saves a new report and returns its path and summary. |
| `explain_failure` | For each run that did not pass: the fault, the failed checks, what the agent saw, and what its tools changed. |
| `compare` | Compares a base report with a candidate: better or same, worse, or incomplete. |
| `scenario_history` | Each scenario's pass rate by commit, in the order of the current branch's Git history, and the commit (or commit range) where the newest failure began. Optional `scenario` and `paths`. |

Paths passed to the tools must stay inside the repository. No tool edits
scenarios or checks.

### Find the commit that broke a scenario

`run_tests` labels its report with the current commit when the working tree
has no uncommitted changes outside `.tracedojo/`, and says `Commit: none` when
it does, because a run of uncommitted code is not evidence about any commit.

`scenario_history` reads every report under `.tracedojo/` (including
`tracedojo test --commit <sha>` reports) and any files or directories you pass
in `paths`, such as downloaded CI reports or a hosted project export
(`.jsonl`). Reports without a commit label are counted and left out. For each
scenario it lists the pass rate at each recorded commit on the current branch,
oldest first, then gives a verdict:

- **Broke at a commit:** the last passing record is the parent of the first
  failing one.
- **Broke between two commits:** it lists up to 20 commits in that range. Check
  one out and call `run_tests` with the same scenario and trials to narrow it.
- **Failing in every recorded commit** or **passing at the newest commit.**

A commit counts as failing when any trial failed under the fault, and as
inconclusive when its no-fault control failed or trials are missing;
inconclusive commits never decide the verdict. Commits outside the current
branch's history (other branches, rewritten commits, or beyond a shallow clone)
are listed separately. When reports come from different versions of the suite,
such as a different scenario selection or an edited config, the output says so,
so check whether the scenario itself changed.

Install the `prove-the-fix` skill so Claude Code follows the reproduce, fix,
rerun, and compare loop:

```sh
npx tracedojo@0.10.0 skill
```

It writes `.claude/skills/prove-the-fix/SKILL.md` and never replaces an
existing file. Use `--out` for another folder.

To run only some scenarios from the command line, pass
`--scenarios lost-confirmation,request-timeout` to `tracedojo test`.

## Troubleshooting

### Setup and output files

- **Init cannot create files:** choose a new starter directory and check whether
  `.github/workflows/tracedojo.yml` already exists. Existing files are preserved.
- **Test exits 2:** check paths, JSON, dependency installation, and adapter exports.
  Raw loader/schema details are suppressed to avoid leaking inputs.
- **Adapter import errors:** run from the repository containing your installed
  dependencies, check the adapter path, and ensure its exports match the adapter
  contract above. Use Node 22.23.1 or newer. Review trusted adapter code locally;
  avoid posting credentials or private traces when requesting support.
- **`--out` already exists:** choose a fresh report filename and, when used, a
  fresh `--summary` filename. TraceDojo opens output files exclusively and does
  not overwrite previous evidence. Archive the previous run instead of deleting
  it just to make the command pass.
- **CI cannot install the SDK:** commit `package.json` and `package-lock.json`
  with the pinned published SDK dependency. If using the optional local archive
  installation, commit that archive too. Avoid local directory links. Validate
  with `npm ci` in a fresh checkout.
- **`npx --no-install tracedojo` cannot start:** `--no-install` never downloads
  a missing package. Right after `npx tracedojo@0.10.0 init`, the project has no
  local `tracedojo` binary, so the command stops with
  `npx canceled due to missing packages and no YES option: ["tracedojo@0.10.0"]`.
  Use `npx tracedojo@0.10.0 test` and `npx tracedojo@0.10.0 compare` until you
  install the SDK. After
  `npm install --save-dev --save-exact @tracedojo/sdk@0.10.0`,
  `npx --no-install tracedojo` runs that local binary.

### Incomplete or failed runs

- **Exit code 3:** the test is incomplete or the comparison is incomparable.
  Inspect the saved report for an untriggered fault, stopped run, missing trials,
  or mismatched task, checks, initial state, or fault schedule. Do not treat it
  as a passing check. Exit 1 means an observed failure or regression; exit 0
  means the command's checks passed, not a guarantee of production reliability.
- **Control fails:** fix ordinary execution before interpreting resilience. No
  fault trials run until the control passes.
- **Trials time out with a real model:** raise `limits.timeoutMs` (default 120000,
  up to 1800000).
- **Fault not reached:** target a tool and occurrence the agent actually calls;
  skipped faults do not establish recovery.

### Saving and comparing evidence

- **Hosted preview disappears:** upload with a project token to save the report.
- **Report too large:** imports/uploads accept at most 5 MB per payload. Reduce
  fixture/trace size or trial count. CLI upload chunks batches into bounded groups.
- **Cannot compare as an improvement:** verify matching task, initial state,
  checks, and fault schedule. A different suite is a different experiment.
