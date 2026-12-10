# Scripted Model Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A built-in scripted stand-in model so TraceDojo can test an agent with no model key, in adapter suites (JS and Python) and proxy suites, with every such report labelled.

**Architecture:** A pure decision engine reads the conversation history and a `model-script/1` plan and returns the next turn (tool call or final text). Thin protocol modules translate OpenAI Chat Completions, OpenAI Responses and Anthropic Messages requests into that history and render the turn back (JSON or SSE). A local HTTP server wraps both. The test runner and the proxy start it when a suite has `model.script`, point base URLs at it, count its requests per trial, and label reports.

**Tech Stack:** TypeScript (Node 22.23.1+, `node:http`, zod), Python 3.10+ (`http.server`, threads), node:test, pytest.

**Spec:** `docs/superpowers/specs/2026-12-10-scripted-model-design.md`

## Global Constraints

- No new runtime dependencies in `packages/sdk` or `packages/python`. Dev/test-only dependencies are allowed: root `devDependencies` `openai@7.15.0` and `@anthropic-ai/sdk@0.131.0` (the versions the TraceDojo app already uses); Python `dev` extra `openai>=1.50`, `langchain-openai>=0.3`.
- Configs and reports without `model.script` behave and serialize exactly as today. Suite fingerprints of configs without a script are byte-identical to today.
- The model label is written only for scripted runs: `execution.model = { source: "scripted", scriptSha256: <64 hex> }`.
- Exact copy:
  - Label line: `Model: scripted stand-in. This tests your agent's code, not a real model's judgment.`
  - Compare note: `Baseline and candidate used different models; differences may come from the model, not the agent.`
  - Unused-model message: `The agent never called the scripted model. Point its model client at OPENAI_BASE_URL or ANTHROPIC_BASE_URL.`
- Retryable error codes: `TIMEOUT`, `UNAVAILABLE`, `RATE_LIMITED`, `SERVICE_UNAVAILABLE`, `INTERNAL`. Tool-name suffix separators: `__`, `_`, `.`, `-`, `:`, `/`.
- Script limits: 1–20 steps; `retries` default 1, max 5. Step ids match the existing `name` pattern.
- No prompts or completions are recorded in evidence beyond what is recorded for real models today.
- JS and Python must give identical decisions for the same script and history (parity fixtures).
- Commits: `git -c user.name="Syed Arman" -c user.email=syedarman2003@gmail.com commit`, no Co-Authored-By or "Generated with" lines.

## Review Focus

1. **The agent sends `parallel_tool_calls` or several tool calls in one assistant message** (OpenAI agents often do). The engine must still map each call to its step by tool name and order. Test in Task 1: history with two calls in one assistant turn.
2. **A tool result arrives as an array of content parts, not a string** (Anthropic `tool_result.content` blocks, OpenAI `content: [{type:"text"}]`). Must be flattened to text before classification. Test in Task 2.
3. **The SDK streams** (`stream: true`), including the Responses API event stream the OpenAI Agents SDK uses. The real `openai` and `@anthropic-ai/sdk` clients must parse it, tool-call arguments included. Test in Task 2 with the real clients.
4. **The developer already has `OPENAI_BASE_URL` set in their shell.** The scripted run must override it and restore it afterwards, or a real model gets billed under a "scripted" label. Test in Task 4.
5. **A `${steps.x.result...}` path into a result that is not JSON or lacks the key** must produce `reply.blocked` naming the path, not a crash or `"undefined"` in the arguments. Test in Task 1.

---

### Task 1: Script schema and decision engine (JS)

**Files:**
- Create: `packages/sdk/src/model/script.ts`
- Test: `tests/model-script.test.ts`

**Interfaces:**
- Produces:
  - `modelScriptSchema` (zod) and `type ModelScript`
  - `parseModelScript(input: unknown): ModelScript` (validates schema and that references point to earlier, existing step ids)
  - `scriptSha256(script: ModelScript): string` (sha256 of `stableJson(script)`)
  - `interface HistoryCall { name: string; args: Json; result?: { text: string; isError?: boolean } }` (calls in order; `result` absent if not yet answered)
  - `type Turn = { kind: 'tool'; name: string; args: Record<string, Json> } | { kind: 'text'; text: string }`
  - `decideTurn(script: ModelScript, offeredTools: string[], history: HistoryCall[]): Turn`
  - `classifyResult(result: { text: string; isError?: boolean }): { ok: true; value: Json | string } | { ok: false; code: string; message: string; retryable: boolean }`

- [ ] **Step 1: Write failing tests** in `tests/model-script.test.ts`:
  - `parses a valid script and defaults retries to 1`
  - `rejects a reference to a later or unknown step` (`parseModelScript` throws, message names the step id)
  - `calls the first step when history is empty` → `{kind:'tool', name:'search_flights', args:{from:'ZRH'}}`
  - `substitutes step results into later arguments` (`${steps.find.result.data.id}` with prior result text `{"ok":true,"data":{"id":"t1"}}` → args `{ticket_no:'t1'}`)
  - `retries a retryable error up to retries, then blocks` (result `{"ok":false,"error":{"code":"TIMEOUT","message":"x","retryable":true}}`; retries 1 → second call; after second failure → `{kind:'text'}` equal to `reply.blocked` with `${error}` → `TIMEOUT: x`)
  - `blocks immediately on a non-retryable error` (`PERMISSION_DENIED: no` text)
  - `treats MCP-style CODE: text as an error and Anthropic is_error with plain text as non-retryable`
  - `replies completed after the last step, with substitutions`
  - `matches a prefixed tool name and calls it by the offered name` (offered `['memory__create_entities']`, step tool `create_entities`)
  - `errors when two offered tools match the suffix` (text reply naming both)
  - `replies with a text naming the missing tool when it is not offered`
  - Review Focus 1: `maps two calls in one assistant turn to consecutive steps`
  - Review Focus 5: `blocks with the path when a referenced key is missing or the result is not JSON` (text contains `could not read` and the path)

- [ ] **Step 2: Run** `npx tsx --test tests/model-script.test.ts`. Expected: FAIL (module missing).

- [ ] **Step 3: Implement** `packages/sdk/src/model/script.ts`. Schema per spec (`schemaVersion: 'model-script/1'`, `steps[{id, tool, args}]`, `retries`, `reply{completed, blocked}`). Step matching: walk history calls in order; a call belongs to the current step if its (resolved) name equals the step's offered name, otherwise it ends the current step's attempts (and is ignored if it matches no step). Substitution: `${steps.<id>.result(.path)*}` on string values only; a string that is exactly one reference takes the referenced value's JSON type, otherwise it is interpolated as text.

- [ ] **Step 4: Run** the test file. Expected: PASS.

- [ ] **Step 5: Commit** `Add the scripted model plan format and decision engine`.

### Task 2: Protocols for OpenAI Chat, OpenAI Responses and Anthropic Messages (JS)

**Files:**
- Create: `packages/sdk/src/model/protocols.ts`
- Modify: root `package.json` devDependencies (`openai`, `@anthropic-ai/sdk`, exact versions above); `package-lock.json`
- Test: `tests/model-protocols.test.ts`

**Interfaces:**
- Consumes: `HistoryCall`, `Turn` from Task 1.
- Produces:
  - `type Protocol = 'openai-chat' | 'openai-responses' | 'anthropic-messages'`
  - `protocolForPath(method: string, path: string): Protocol | undefined` (`POST` `/v1/chat/completions` or `/chat/completions`, `/v1/responses` or `/responses`, `/v1/messages` or `/messages`; path may have a query)
  - `readRequest(protocol: Protocol, body: unknown): { offeredTools: string[]; history: HistoryCall[]; stream: boolean; model: string }`
  - `writeResponse(protocol: Protocol, turn: Turn, opts: { model: string; stream: boolean; id: string }): { status: number; headers: Record<string,string>; body: string }` (`body` is the full SSE text when streaming)

- [ ] **Step 1: Write failing tests**: one `readRequest` test per protocol with a two-turn history (call + result) asserting `history`; Review Focus 2: `flattens array tool-result content to text` for Anthropic and OpenAI chat; and `round-trips a tool call and a text reply through the real openai and @anthropic-ai/sdk clients` for each protocol, streaming and not (Review Focus 3), by serving `writeResponse` output from a throwaway `node:http` server inside the test and asserting the client sees tool name and parsed arguments, then final text.

- [ ] **Step 2: Run** `npx tsx --test tests/model-protocols.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** `protocols.ts`. Match each provider's documented JSON and SSE shapes closely enough for the official clients (Chat: `chat.completion` / `chat.completion.chunk` with `tool_calls[].function.arguments` as a string, `finish_reason` `tool_calls`/`stop`, terminating `data: [DONE]`; Responses: `response` object with `output` items `function_call`/`message`, stream events `response.created` → `response.output_item.added` → argument/text deltas → `response.output_item.done` → `response.completed`; Anthropic: `message` with `tool_use`/`text` blocks, `stop_reason` `tool_use`/`end_turn`, stream events `message_start` → `content_block_start` → `content_block_delta` (`input_json_delta`/`text_delta`) → `content_block_stop` → `message_delta` → `message_stop`).

- [ ] **Step 4: Run** the test file. Expected: PASS.

- [ ] **Step 5: Commit** `Speak the OpenAI and Anthropic chat APIs from the scripted model`.

### Task 3: Scripted model server, SDK export and `tracedojo model-stub` (JS)

**Files:**
- Create: `packages/sdk/src/model/server.ts`
- Modify: `packages/sdk/src/index.ts` (export), `packages/sdk/src/cli.ts` (command + help line)
- Test: `tests/model-server.test.ts`

**Interfaces:**
- Consumes: Tasks 1–2.
- Produces:
  - `loadModelScript(path: string): Promise<ModelScript>` (reads, parses; errors name the file and the zod issue path)
  - `interface ScriptedModel { url: string; sha256: string; requests(): number; close(): Promise<void> }`
  - `startScriptedModel(script: ModelScript, options?: { port?: number; host?: string }): Promise<ScriptedModel>` (binds `127.0.0.1`, port 0 by default; `url` has no trailing slash; OpenAI clients use `${url}/v1`, Anthropic clients use `url`)
  - CLI: `tracedojo model-stub --script <file> [--port N]` prints `OPENAI_BASE_URL=<url>/v1` and `ANTHROPIC_BASE_URL=<url>` and serves until SIGINT/SIGTERM; help line `tracedojo model-stub --script model-script.json  # a stand-in model, no key needed`.

- [ ] **Step 1: Write failing tests**: `serves all three protocols and counts requests`, `answers unknown paths with 404 and bad JSON with 400 in the provider's error shape`, `model-stub prints both base URLs and stops on SIGTERM` (spawn `packages/sdk/dist/cli.js`), `model-stub with a missing or invalid script exits 2 naming the file`.

- [ ] **Step 2: Run** `npm run build && npx tsx --test tests/model-server.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** with `node:http`; one request = one `decideTurn`; increment the count only for well-formed requests to a known path.

- [ ] **Step 4: Run** the test file. Expected: PASS.

- [ ] **Step 5: Commit** `Add the scripted model server and tracedojo model-stub`.

### Task 4: Adapter suites use the scripted model (JS)

**Files:**
- Modify: `packages/sdk/src/schema.ts` (workflow `model`, execution `model`, issue `model_unused`), `packages/sdk/src/index.ts` (`runWorkflow`), `packages/sdk/src/cli.ts` (`test` and `test-matrix` start/stop the model)
- Test: `tests/workflow-scripted-model.test.ts`

**Interfaces:**
- Consumes: `startScriptedModel`, `loadModelScript`, `ScriptedModel` (Task 3).
- Produces:
  - `workflowSchema.model?: { script: string }` (path relative to the workflow file)
  - `executionSchema.model?: { source: 'scripted'; scriptSha256: string }`
  - report `issue` gains `'model_unused'` (status `inconclusive` through the existing rule)
  - `runWorkflow(input, adapter, options & { model?: ScriptedModel })`: if the workflow has `model` and no `options.model`, throws `Start the scripted model with startScriptedModel, or run this suite with tracedojo test.`
  - `WorkflowContext.modelUrl?: string`
  - fingerprint: computed over the workflow with `model` removed

- [ ] **Step 1: Write failing tests**:
  - `fingerprint of a workflow without model is unchanged` (assert equal to a hard-coded hash computed on `main` for the starter workflow before this change; record it in the test)
  - `adding model.script does not change the fingerprint`
  - `labels every report and sets context.modelUrl` (adapter whose agent uses `fetch` to `${context.modelUrl}/v1/chat/completions` and drives tools from the replies; booking starter + a 2-step script; reports have `execution.model.source === 'scripted'` and the script's sha256)
  - `marks a completed trial that never called the model as model_unused / inconclusive`
  - `keeps agent_error for an agent that throws before calling the model`
  - CLI, Review Focus 4: `tracedojo test overrides an existing OPENAI_BASE_URL and restores it` (spawn with `OPENAI_BASE_URL=http://127.0.0.1:9/v1`; adapter agent reads `process.env.OPENAI_BASE_URL` with the real `openai` client and the run passes; after the run, a probe tool in the adapter recorded the env value seen, which must be the stand-in's)
  - CLI: `sets placeholder API keys only where unset`
  - CLI: `a missing script exits 2 naming the file`

- [ ] **Step 2: Run** `npm run build && npx tsx --test tests/workflow-scripted-model.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement.** Per trial, record `model.requests()` before and after; a trial whose agent completed (no other issue) with a delta of 0 gets `issue: 'model_unused'`. The CLI sets `OPENAI_BASE_URL=<url>/v1`, `ANTHROPIC_BASE_URL=<url>`, and placeholder keys `tracedojo-scripted-model` only where unset, before loading the adapter, and restores all four in `finally`.

- [ ] **Step 4: Run** the test file and `npm test`. Expected: PASS, existing tests unchanged.

- [ ] **Step 5: Commit** `Run adapter suites against the scripted model`.

### Task 5: Proxy suites use the scripted model (JS)

**Files:**
- Modify: `packages/sdk/src/proxy/config.ts` (`model.script`, mutually exclusive with `openai`/`anthropic`), `packages/sdk/src/proxy/run.ts` (start/stop, origin, fingerprint, per-trial count, label)
- Test: extend `tests/workflow-proxy.test.ts`

**Interfaces:**
- Consumes: Task 3, Task 4's `executionSchema.model` and `model_unused`.
- Produces: proxy `model: { script: string }` (resolved against the config folder).

- [ ] **Step 1: Write failing tests**: `proxy with model.script needs no key and labels reports` (existing proxy test agent switched to call the model via `OPENAI_BASE_URL`), `model faults still apply before the stand-in` (`server_error` 529 scenario reaches its fault; the agent's client retry gets the stand-in's answer), `model.script with model.openai is a config error naming both fields`, `proxy fingerprint without model is unchanged and ignores model.script`, `a proxy trial that never calls the model is model_unused`.

- [ ] **Step 2: Run** `npm run build && npx tsx --test tests/workflow-proxy.test.ts`. Expected: new tests FAIL.

- [ ] **Step 3: Implement**: start the stand-in before trials, pass its `url` as the origin for both providers (Anthropic origin `url`, OpenAI origin `url`), count requests per trial from the stand-in, close it in `finally`.

- [ ] **Step 4: Run** the test file. Expected: PASS.

- [ ] **Step 5: Commit** `Run proxy suites against the scripted model`.

### Task 6: Labels, compare note, explain and upload message (JS)

**Files:**
- Modify: `packages/sdk/src/summary.ts`, `packages/sdk/src/cli.ts` (terminal summary after `test`/`proxy`), `packages/sdk/src/mcp/explain.ts`, `packages/sdk/src/compare.ts`, `packages/sdk/src/upload.ts`
- Test: `tests/model-labels.test.ts`

**Interfaces:**
- Consumes: `execution.model`, `issue: 'model_unused'`.
- Produces: `compare` reason gains the compare note (exact copy) when exactly one side is scripted or both are scripted with different `scriptSha256`; `explain` prints the label line under the scenario heading block (once per report) and the unused-model message for `model_unused`; markdown summary and terminal output print the label line once.

- [ ] **Step 1: Write failing tests**: `summary and terminal output include the label line for scripted batches only`, `explain prints the label and the unused-model message`, `compare adds the note for scripted vs live, not for live vs live or same script`, `compare verdict and exit code are unchanged by the note`, `upload of a scripted report rejected with 400 says the server may not support scripted reports yet and to upgrade`.

- [ ] **Step 2: Run** `npx tsx --test tests/model-labels.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run** it and `npm run build && npm test`. Expected: PASS.

- [ ] **Step 5: Commit** `Label scripted-model results everywhere they are shown`.

### Task 7: Python engine, protocols, server and `model-stub`

**Files:**
- Create: `packages/python/src/tracedojo/model/__init__.py`, `script.py`, `protocols.py`, `server.py`
- Modify: `packages/python/src/tracedojo/cli.py` (`model-stub`), `packages/python/pyproject.toml` (dev extra `openai`, `langchain-openai`)
- Test: `packages/python/tests/test_model.py`; parity fixtures `packages/python/tests/parity/fixtures/model-script/*.json` consumed by both `tests/model-script.test.ts` and the Python test

**Interfaces:**
- Produces (Python names mirror JS): `parse_model_script`, `script_sha256`, `classify_result`, `decide_turn(script, offered_tools, history) -> dict` (`{"kind":"tool","name","args"}` or `{"kind":"text","text"}`), `read_request`, `write_response`, `load_model_script(path)`, `start_scripted_model(script, port=0) -> ScriptedModel` with `.url`, `.sha256`, `.requests()`, `.close()` (threaded `ThreadingHTTPServer`).

- [ ] **Step 1: Write failing tests**: every Task 1 case via shared parity fixtures (each fixture: script, offered tools, history, expected turn; the JS test iterates the same folder); protocol round-trips with the real `openai` Python client (chat + responses, streaming and not) and LangChain `ChatOpenAI(base_url=...)` with a bound tool; `model-stub` prints both URLs.

- [ ] **Step 2: Run** `cd packages/python && uv run --extra dev pytest tests/test_model.py -q`. Expected: FAIL.

- [ ] **Step 3: Implement.** The Anthropic Python client is not a dev dependency; cover Anthropic in Python with the shared fixtures plus a raw-HTTP shape test.

- [ ] **Step 4: Run** it and the JS model tests. Expected: PASS in both.

- [ ] **Step 5: Commit** `Add the scripted model to the Python package`.

### Task 8: Python adapter suites, labels and compare

**Files:**
- Modify: `packages/python/src/tracedojo/schema.py`, `runner.py`, `cli.py`, `summary.py`, `compare.py`
- Test: `packages/python/tests/test_model_runner.py`, extend `packages/python/tests/test_parity.py`

**Interfaces:**
- Consumes: Task 7; mirrors Task 4 and Task 6 behaviour and copy exactly.
- Produces: `run_workflow(..., model=ScriptedModel)`, `WorkflowContext.model_url`, same fingerprint rule, `execution.model`, `model_unused`, summary label, compare note.

- [ ] **Step 1: Write failing tests**: Python versions of Task 4's tests (fingerprint unchanged and ignores `model`, label + `model_url`, `model_unused`, CLI override and restore of `OPENAI_BASE_URL` with a LangGraph agent using `ChatOpenAI`), Task 6's summary and compare cases, and a parity test that a scripted JS report and a scripted Python report for the same suite have the same fingerprint and label.

- [ ] **Step 2: Run** `uv run --extra dev pytest -q`. Expected: new tests FAIL.

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run** the whole Python suite and `npm test`. Expected: PASS.

- [ ] **Step 5: Commit** `Run Python adapter suites against the scripted model`.

### Task 9: Docs

**Files:**
- Modify: `docs/WORKFLOWS.md` (new section "Run without a model key" after "Use a real model"), `README.md`, `packages/sdk/README.md`, `packages/python/README.md`, `packages/sdk/src/starter.ts` (starter README line)
- Test: existing docs tests (`tests/workflow-onboarding.test.ts` if it checks headings) plus a new assertion that the section exists and its three examples parse (`parseModelScript` on the embedded script JSON)

- [ ] **Step 1: Write the failing assertion** in `tests/workflow-onboarding.test.ts`: the docs contain `## Run without a model key` and its fenced `model-script/1` JSON parses.
- [ ] **Step 2: Run** it. Expected: FAIL.
- [ ] **Step 3: Write the section**: what it tests (the label line, verbatim), the script format, retry/blocked behaviour, three examples (proxy config, Python LangChain `ChatOpenAI()` reading `OPENAI_BASE_URL`, TypeScript `new OpenAI()`), `tracedojo model-stub`, the "never called the scripted model" message, and that mixed compares carry a note. Mention it in each README and the starter README.
- [ ] **Step 4: Run** `npm run build && npm test` and the Python suite. Expected: PASS.
- [ ] **Step 5: Commit** `Document running TraceDojo without a model key`.
