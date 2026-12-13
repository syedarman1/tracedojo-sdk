<!-- SPDX-License-Identifier: Apache-2.0 -->

# Book one meeting with an OpenAI-client agent, no key

A real agent loop on the official `openai` Python client (`AsyncOpenAI()`, Chat
Completions with tool calling), run against a scripted stand-in model. No model
key, no charges, no real services.

The agent needs the `openai` package. Install it next to TraceDojo:

```sh
pip install openai
```

With uvx, add `--with openai` instead: `uvx --with openai tracedojo test …`.

Then run it from the folder above this one, with `OPENAI_API_KEY` unset:

```sh
tracedojo test --config dojo/workflow.json --adapter dojo/adapter.py --out .tracedojo/first-report.json
```

Every result should pass, and the output says:

> Model: scripted stand-in. This tests your agent's code, not a real model's judgment.

## What is in here

- `workflow.json`: the task, the starting state, the checks and five failure
  scenarios on `reserve_slot`: a lost confirmation, a request timeout, temporary
  unavailability, a malformed response and revoked permission.
  `"model": { "script": "model-script.json" }` turns on the stand-in model.
- `model-script.json`: the stand-in's plan. It calls `reserve_slot` once, retries
  once after a retryable error, then replies.
- `adapter.py`: the simulated booking service (`tools`) and the agent
  (`create_agent`). The agent sends the task to `AsyncOpenAI()`, runs each tool
  call the model asks for through `context.call`, and loops until the model
  answers.

`tracedojo test` starts the stand-in, points `OPENAI_BASE_URL` at it before the
adapter loads, and puts the old value back afterwards. It always replaces a base
URL already set in your shell, so this run never reaches a paid model.

## Break it, then fix it

The agent adds an idempotency key to every booking, so a retry after a lost
confirmation finds the first booking instead of making a second. In
`adapter.py`, change this line:

```python
operation_key = f"book-{args['customerId']}-{args['slot']}"
```

to a new key on every call (`uuid` is already imported):

```python
operation_key = str(uuid.uuid4())
```

Run the same test command. It exits 1: in the lost-confirmation and malformed
scenarios the booking went through, the stand-in retried, and the retry booked a
second meeting, so "Exactly one booking" fails. Put the stable key back and it
passes again.

## Use your own agent

Replace `create_agent` with your agent and `tools` with simulations of your
services, and route every tool call through `await context.call(name, args)`.
Write `model-script.json` as the plan you expect your model to follow; see
https://tracedojo.com/docs#run-without-a-model-key for the format. A LangChain
agent works the same way: `ChatOpenAI()` with no `base_url` also reads
`OPENAI_BASE_URL`. When you have a key, remove `model` from `workflow.json` to run
the same suite against your real model.

Add `.tracedojo/` to `.gitignore`; reports can contain application data.
