# Book one meeting with an OpenAI-client agent, no key

A real agent loop on the official `openai` npm client (`new OpenAI()`, Chat Completions with tool calling), run against a scripted stand-in model. No model key, no charges, no real services.

Run from your repository:

```sh
npx --no-install tracedojo test --config PATH/workflow.json --adapter PATH/adapter.mjs --out .tracedojo/first-report.json
```

Replace PATH with this directory. Leave `OPENAI_API_KEY` unset; it is not needed. Every result should pass, and the report says:

> Model: scripted stand-in. This tests your agent's code, not a real model's judgment.

## What is in here

- `workflow.json`: the task, the starting state, the checks and five failure scenarios on `reserve_slot`: a lost confirmation, a request timeout, temporary unavailability, a malformed response and revoked permission. `"model": { "script": "model-script.json" }` turns on the stand-in model.
- `model-script.json`: the stand-in's plan. It calls `reserve_slot` once, retries once after a retryable error, then replies.
- `adapter.mjs`: the simulated booking service (`tools`) and the agent (`createAgent`). The agent sends the task to `new OpenAI()`, runs each tool call the model asks for through `context.call`, and loops until the model answers.

`tracedojo test` starts the stand-in, points `OPENAI_BASE_URL` at it before the adapter loads, and puts the old value back afterwards. It always replaces a base URL already set in your shell, so this run never reaches a paid model.

## Break it, then fix it

The agent adds an idempotency key to every booking, so a retry after a lost confirmation finds the first booking instead of making a second. In `adapter.mjs`, change this line:

```js
const operationKey = `book-${args.customerId}-${args.slot}`;
```

to a new key on every call:

```js
const operationKey = crypto.randomUUID();
```

Run the same test command. It exits 1: in the lost-confirmation and malformed scenarios the booking went through, the stand-in retried, and the retry booked a second meeting, so "Exactly one booking" fails. Put the stable key back and it passes again.

## Use your own agent

Replace `createAgent` with your agent and `tools` with simulations of your services, and route every tool call through `context.call`. Write `model-script.json` as the plan you expect your model to follow; see https://tracedojo.com/docs#run-without-a-model-key for the format. When you have a key, remove `model` from `workflow.json` to run the same suite against your real model.

The adapter runs with your permissions, not in a sandbox. Add .tracedojo/ to .gitignore; reports can contain application data.
