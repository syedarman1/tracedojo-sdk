# Scripted model: run TraceDojo without a model key

## Why

Three simulated developers tried TraceDojo on their own open-source agents
(Python LangGraph, TypeScript OpenAI SDK, an MCP client). Each found a real bug,
and each had to hand-write a fake model first, because TraceDojo has no way to
run an agent without a real, billed model key. Their estimates put a real
developer at 1.5 to 3.5 hours and most would quit before seeing a result.

The goal is that a developer can point TraceDojo at their own agent and get a
result with no key and no cost, and that CI can run the suite with no secrets.

## What it tests (honesty requirement)

A scripted model tests the agent's own code: retries, idempotency, crash
handling, exit codes and what the agent reports. It does not test a real
model's judgment. All three bugs the simulated developers found were code bugs,
so this is valuable, but every report produced with the scripted model must say
so, everywhere results are shown, so nobody reads "passed" as "a real model
handles this".

## Goals

- A built-in scripted stand-in model that speaks the OpenAI Chat Completions,
  OpenAI Responses and Anthropic Messages HTTP APIs, streaming and non-streaming.
- It follows a short plan the developer writes (which tools to call with which
  arguments, and what to say at the end) and reacts to tool results the way a
  careful model would: retry retryable errors, stop on non-retryable ones, and
  report honestly.
- Works for both kinds of suite:
  - **Proxy suites** (unchanged agent behind `tracedojo proxy`): set
    `"model": { "script": "model-script.json" }` in the proxy config.
  - **Adapter suites** (`tracedojo test` with an adapter, JS or Python): set
    `"model": { "script": "model-script.json" }` in `workflow.json`; the runner
    starts the stand-in and points `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL` at it,
    so an agent whose SDK client reads those variables needs no code change.
  - A standalone `tracedojo model-stub --script x.json [--port N]` that prints
    its URL, for agents that take a base URL another way.
- Model faults (`rate_limited`, `server_error`, `stream_cut`, `model_timeout`,
  `stream_stall`) still apply in proxy suites, because the proxy injects them
  before forwarding to the stand-in.
- Reports record that the scripted model was used, and the CLI summary,
  `explain`, the MCP tools and the hosted report view label it.
- Same-run determinism: the same script, suite and agent give the same result
  every run.
- Docs: a "Run without a model key" section with a proxy example, a Python
  (LangChain `ChatOpenAI`) example and a TypeScript (OpenAI SDK) example.

## Non-goals

- Record-and-replay of real model traffic (a later feature).
- Simulating model judgment, reasoning, or natural-language variety. The
  stand-in is deliberately literal.
- Local LLMs (Ollama etc.).
- Gemini's API format (OpenAI and Anthropic cover the three stacks tested;
  Gemini can come later).
- Embeddings, images, audio, or any endpoint other than the three chat APIs.

## Anti-goals

- A scripted run that is indistinguishable from a real-model run in any report,
  summary, upload or comparison.
- `compare` silently treating a scripted baseline and a real-model candidate as
  equivalent. Mixed comparisons must be flagged (see Comparisons).
- Requiring a dummy API key the developer has to know about. The runner and
  proxy set a placeholder key when the scripted model is in use so SDKs that
  refuse to start without one still start.

## Constraints

- The SDK (`packages/sdk`, TypeScript, Node 22.23.1+) and the Python package
  (`packages/python`) are kept in parity; Python must support adapter suites
  with the scripted model too. The stand-in server itself can be implemented in
  each language (preferred, no cross-runtime dependency) as long as both pass
  the same behaviour tests.
- No new runtime dependencies in either package.
- Evidence rules stay as they are: no prompts or completions recorded beyond
  what is recorded today for real models.
- Existing configs without `model.script` behave exactly as before.

## The script format

`model-script.json` (schema version `model-script/1`):

```json
{
  "schemaVersion": "model-script/1",
  "steps": [
    { "id": "find", "tool": "search_flights", "args": { "from": "ZRH", "to": "JFK" } },
    { "id": "cancel", "tool": "cancel_ticket", "args": { "ticket_no": "${steps.find.result.data.ticket}" } }
  ],
  "retries": 2,
  "reply": {
    "completed": "Done. Cancelled ticket ${steps.cancel.result}.",
    "blocked": "I could not finish: ${error}."
  }
}
```

- `steps`: 1 to 20 tool calls, made in order, one per model turn.
- `args`: JSON. String values may contain `${...}` references:
  - `${steps.<id>.result}` the previous step's result (parsed JSON when the
    result is JSON, else text), with dotted paths into it
    (`${steps.find.result.data.flights.0.id}`).
  - A reference to a step that comes later, or to an unknown step id, is a
    validation error at load time. A path that is missing from the actual
    result makes the stand-in answer with `reply.blocked` ("could not read
    `<path>` from step `<id>`"). (Our call: there are no task-input references.
    `task` is free text in both suite formats, and adding keyed task input would
    change the workflow schema and fingerprints for little gain; the script
    author already knows the task.)
- `retries`: how many times to retry a step after a retryable error (default 1,
  max 5).
- `reply.completed` / `reply.blocked`: the final assistant text. `${error}` is
  the last error code and message.

Optional later fields are left to the builder (for example per-step `retries`).

## How the stand-in decides each response

The HTTP APIs are stateless: the agent resends the conversation each turn. The
stand-in reads the conversation history in the request and works out where it
is:

1. Collect, in order, the tool calls the assistant made and the tool result
   that followed each one.
2. Walk the script's steps. For each step, look at the attempts for it:
   - last attempt succeeded: the step is done; continue.
   - last attempt failed with a retryable error and attempts ≤ `retries`: answer
     with the same tool call again.
   - last attempt failed with a non-retryable error, or retries are used up:
     answer with `reply.blocked`.
   - no attempt yet: answer with this step's tool call.
3. All steps done: answer with `reply.completed`.
4. If the request offers no tools, or offers tools that don't include the next
   step's tool: answer with a text reply naming the missing tool (the run then
   fails visibly rather than hanging).

Classifying a tool result as an error, in this order:

- JSON with `ok: false` and an `error` object (TraceDojo's simulated tool
  envelope): error; `error.retryable` decides retryable.
- Text starting with an upper-case code and a colon (`TIMEOUT: ...`, the
  proxy's MCP fault format), or the Anthropic `is_error: true` flag with such
  text: error; codes `TIMEOUT`, `UNAVAILABLE`, `RATE_LIMITED`,
  `SERVICE_UNAVAILABLE`, `INTERNAL` are retryable, everything else is not.
- Anything else: success.

A step's identity in the history is its tool name plus its position: the Nth
group of consecutive calls to the same tool belongs to the Nth step using that
tool.

Tool names (our call): a step's `tool` matches an offered tool with exactly that
name; if none does, it matches the single offered tool whose name ends with the
step's tool after a separator (`__`, `_`, `.`, `-`, `:`, `/`), which covers MCP
clients that prefix server names (`memory__create_entities`). Two or more such
matches is an error reply naming the candidates. The stand-in calls the tool by
the offered name.

## Where it plugs in

- **Proxy:** `model` in `proxy/1` config gains an optional `script` field
  (path, resolved against the config folder). When set, the proxy starts the
  stand-in in-process on a local port and uses it as the upstream origin for
  both providers. `model.openai`/`model.anthropic` and `model.script` are
  mutually exclusive. The proxy already sets the agent's base URLs, so the
  agent cannot bypass it except by hard-coding a URL (see "Proving the
  stand-in was used").
- **Adapter suites:** `workflow.json` gains optional
  `"model": { "script": "..." }`. `tracedojo test` (JS and Python) starts the
  stand-in before loading the adapter, always sets (overriding any existing
  value) `OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL`, sets placeholder
  `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` only where unset, restores the previous
  values afterwards, and stops the stand-in. The adapter context
  also exposes the URL (`context.modelUrl` in JS, `context.model_url` in
  Python) for agents that need it explicitly.
- **Standalone:** `tracedojo model-stub --script x.json [--port N]` prints
  `OPENAI_BASE_URL=...` and `ANTHROPIC_BASE_URL=...` lines and serves until
  stopped. Both CLIs.
- **SDK export:** `startScriptedModel(script) -> { url, close }` in JS and the
  Python equivalent, for tests that manage it themselves.

## Proving the stand-in was used

The stand-in counts the requests it answers per trial. A scripted trial in
which the agent made zero requests to it, yet completed, is not trustworthy:
the agent may have called a real model through a hard-coded URL or its own
client. Such a trial is reported inconclusive with the message "The agent never
called the scripted model. Point its model client at OPENAI_BASE_URL or
ANTHROPIC_BASE_URL." using the existing inconclusive path (no new `issue` value
unless the builder finds the existing ones can't carry the message). A trial
where the agent made no model request at all because it crashed first keeps its
normal outcome.

## Reports and labelling

- The label goes on each report (not only the batch), because `upload` sends
  individual reports to the hosted service:
  `execution.model: { source: "scripted", scriptSha256: "<hex>" }` (or wherever
  the builder finds per-report metadata already lives).
- Our call: the field is written only for scripted runs. Live runs and older
  reports have no field and both mean "not scripted". That keeps every existing
  report byte-identical and limits the strict-schema risk below to scripted
  reports.
- Schemas are strict, so older SDKs and the hosted server (pinned to the SDK
  version it was built with) will reject scripted reports until they upgrade.
  Release order: publish the SDK, then sync the site to it before announcing
  the feature. The `upload` command's error for a rejected scripted report should
  say to upgrade or that the server does not support scripted reports yet.
- The CLI summary, `--summary` markdown, `explain`, and the MCP tools print one
  line: "Model: scripted stand-in. This tests your agent's code, not a real
  model's judgment."
- The hosted report view shows a "Scripted model" label on such runs (the web
  app is in the private TraceDojo repo; that part ships with the next site
  sync).

## Comparisons

`compare` between a scripted batch and a non-scripted one, or between two
scripted batches with different script hashes, still runs and returns a normal
verdict, with a note in its reason and summary ("Baseline and candidate used
different models; differences may come from the model, not the agent.").
Exit codes are unchanged.

For that to work, the suite fingerprint must leave out the workflow's `model`
field (and the proxy config's `model` field): fingerprints of configs without a
script must stay byte-identical to today, so existing baselines still match.
Non-scripted (live or older) on both sides is not flagged.

## Approaches considered

1. **Scripted stand-in model (chosen).** Free, deterministic, works in CI, tests
   the agent's code under faults. Realistic only as far as the script goes.
2. **Record once, replay.** Real model decisions, but needs a key once and the
   replay breaks as soon as a fault sends the conversation somewhere the
   recording never went, which is most fault runs. Deferred.
3. **Local open-weights model.** Real model with no key, but a multi-GB
   download, slow CI, and a small model's mistakes would hide the agent's bugs.
   Rejected.

The owner picked approach 1.

## Left to the builder

- Internal module layout, server framework (plain `node:http` /
  `http.server`), port selection.
- SSE event shapes for each API's streaming mode, matched closely enough that
  the official OpenAI and Anthropic SDKs (JS and Python) and LangChain's
  `ChatOpenAI` accept them. Tests must run those real SDK clients against the
  stand-in where the packages are already dev dependencies; otherwise use
  recorded response shapes.
- Tool-call id generation and the exact JSON-schema validation messages.
- Whether `init` templates gain an optional script; at minimum the starter
  README mentions the feature.
