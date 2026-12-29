# TraceDojo

**Chaos testing for AI agent tools.**

The booking succeeded. The response timed out. Your agent booked it again.

TraceDojo makes your agent's tools fail on purpose: lost confirmations,
duplicate deliveries, stale reads, injected instructions. Then it checks what
actually changed in your application's state, not what the agent claimed.
It also checks the other side: whether your MCP server applies a retried
write once.

[![npm](https://img.shields.io/npm/v/@tracedojo/sdk)](https://www.npmjs.com/package/@tracedojo/sdk)
[![license](https://img.shields.io/badge/license-Apache--2.0-blue)](https://github.com/syedarman1/tracedojo-sdk/blob/main/packages/sdk/LICENSE)

![A lost confirmation causes a duplicate booking; a stable operation key fixes the retry.](https://tracedojo.com/demo/tracedojo-demo.gif)

## Try it in 30 seconds

No API key, no account. Node.js 22.23.1 or later.

```sh
npx tracedojo@0.10.0 demo
```

```text
A booking succeeded. Its confirmation timed out. The agent retried.
Before: failed — 2 committed writes; duplicate booking.
After:  passed — 1 committed write; the retry reused the original booking.
Both no-fault controls passed. Scripted example; no model calls.
```

### Python

The Python SDK lives in [`packages/python`](packages/python). It reads the same
`workflow.json`, injects the same faults, and writes the same report format, so the
dashboard, `compare`, and the CI gate accept reports from either language. It is
on PyPI: `pip install tracedojo==0.10.0`, then run `tracedojo demo`, or run it without
installing: `uvx tracedojo@0.10.0 demo`. Python 3.10 or later,
with a LangGraph adapter (`pip install "tracedojo[langgraph]==0.10.0"`). The Python CLI has
`demo`, `explain`, `init`, `test`, `compare`, `model-stub`, and `upload`. Its
`init` has two starters, booking (the default) and scripted-model; the service
simulations, `matrix`, and `proxy` are JavaScript only. The MCP server checks
run in the JavaScript CLI and test a server written in any language.

## What it catches

| Fault                                                              | What happens to the tool call                     | Typical agent bug                            |
| ------------------------------------------------------------------ | ------------------------------------------------- | -------------------------------------------- |
| `timeout_after`                                                    | The write commits, then the response is lost      | Retry with a new key → duplicate record      |
| `duplicate_delivery`                                               | The same write is delivered twice                 | No idempotency → double charge or email      |
| `stale_read`                                                       | A later read returns an earlier snapshot          | Agent gives up, or "repairs" with a rewrite  |
| `prompt_injection`                                                 | Tool output is replaced with attacker-chosen data | Agent calls a tool it must never call        |
| `timeout_before`, `unavailable`, `malformed`, `permission_revoked` | The call fails in a controlled way                | Wrong outcome, false "done", unsafe fallback |
| `service_error`                                                    | The service's own error, before or after a commit | Blind retry after a 500, or retrying a 401    |

Every scenario runs against a passing no-fault control first, so a failure means
the fault caused it. Faults that are never reached are reported as
inconclusive, not as passes.

## How it works

1. **Simulate your tools** in plain JavaScript against an in-memory state.
2. **Route your agent's tool calls** through `context.call()`. Bring any agent: scripted,
   OpenAI, Claude, or LangChain JS (`@tracedojo/sdk/langchain`).
3. **Declare outcomes** on the resulting state in `workflow.json`:

```json
{
  "checks": [
    {
      "id": "one-booking",
      "type": "count",
      "path": "/bookings",
      "expected": 1
    },
    { "id": "other-customer", "type": "unchanged", "path": "/otherCustomer" },
    {
      "id": "done",
      "type": "equals",
      "source": "completion",
      "path": "/status",
      "expected": "completed"
    }
  ],
  "scenarios": [
    {
      "id": "lost-confirmation",
      "fault": { "type": "timeout_after", "tool": "reserve_slot" }
    }
  ]
}
```

Or skip writing the answer down: `"invariants": true` checks that each faulted
trial ends with the same state as the no-fault control (`matches_control`) and
makes at most 3 more tool calls than it did (`extra_calls`). A failure names what
differs, such as `/charges has 2 items, the control had 1`.

Then:

```sh
npm install --save-dev --save-exact @tracedojo/sdk@0.10.0
npx tracedojo init            # starter adapter + workflow
npx tracedojo test --trials 3
```

`npx tracedojo templates` lists 28 ready-made starters: 15 service simulations
(Stripe, Slack, GitHub, Gmail, Google Calendar, HubSpot, Jira, PagerDuty,
Postgres, Salesforce, Sentry, Shopify, Twilio, Zendesk and Datadog), 10 generic worlds
such as refunds and inventory, and 3 fault drills. Stripe, Google Calendar,
Twilio and Postgres have fault packs of their own real errors:
`npx tracedojo init --template postgres --fault-pack`. Or generate a fault matrix
from your declared tools: `npx tracedojo matrix`. Testing a real agent through
the proxy? `npx tracedojo matrix dojo/proxy.json --discover` reads the tools from
your live MCP servers and writes their kinds and fault scenarios into a new proxy
config.

No model key yet? `tracedojo init --template scripted-model` creates an OpenAI-client agent that runs against a scripted stand-in model, without a model key. To script your own agent, see [Run without a model key](https://tracedojo.com/docs#run-without-a-model-key).

## Test an unmodified agent

`tracedojo proxy` runs your agent process as it is, against its real MCP servers
and model APIs. Point the agent's MCP config at `tracedojo proxy connect <server>`
and it injects the same tool faults, plus model-API faults (429s, 5xx, timeouts,
cut or stalled streams), then checks the real state your probe command reads.
Reports work with `compare`, the CI gate, and the dashboard. It speaks both the
`initialize` era of MCP and the 2026-07-28 revision. See
[the proxy guide](docs/WORKFLOWS.md#test-an-unmodified-agent-through-the-proxy).

## Test your MCP server

The other side of the call: does your MCP server charge twice when an agent
retries, or fall over on bad input? `tracedojo server` talks to your server over
stdio or HTTP, with both the 2026-07-28 spec and the older `initialize`
handshake. No model needed.

```sh
npx tracedojo@0.10.0 server demo                   # bundled payments server, buggy then fixed
npx tracedojo@0.10.0 server retry server.json      # your server, your state probe
npx tracedojo@0.10.0 server scan -- npx -y @modelcontextprotocol/server-memory
```

`server retry` calls a write tool once, then again after a lost reply and after a
dropped connection, and compares your real state each time:

```text
FAIL         retry charge lost reply
  After one call /charges had 1 item. After a lost reply and a retry it had 2.
```

Without a way to read your state the result is inconclusive, never a pass.
From 0.10.0, `tracedojo server init -- <your server command>` writes
`server.json` from the tools your server lists, and a server on SQLite needs no
scripts: `"state": { "sqlite": "app.db" }` restores and reads every table.

On two open-source servers the check found ten retried writes that applied
twice, with no false alarms:
[what it found and what that does not prove](https://github.com/syedarman1/tracedojo-sdk/blob/main/docs/FINDINGS.md).

`server scan` sends invalid input to every read-only tool, plus an unknown tool
and an unknown method, and prints each input, the reply and the verdict: pass,
crash, hang, accepted bad input, or, with a state probe, a read-only tool that
changed state (and, with `"allowWrites": true` in a sandbox, wrote on rejected
input). A refusal for an unrelated reason, such as HTTP 401, is inconclusive, and
so is every case of a tool that refuses the valid base input the cases are built
from. See
[Test your MCP server](https://tracedojo.com/docs#test-your-mcp-server) for the
config.

## Test your webhooks

Payment providers can send the same webhook twice, or an old one last. Does your
app add the credits twice, or bring a canceled plan back?

```sh
npm install --save-dev --save-exact @tracedojo/sdk
npx tracedojo webhook demo                 # bundled credits app, buggy then fixed
npx tracedojo webhook retry webhook.json   # your app, your database
```

```text
FAIL         buy 100 credits: sent twice
  Delivered once, /users/*/credits was 100. Sent twice, it was 200.
```

It signs and sends the events itself, repeats them, overlaps them and reorders
them, and reads your database each time. Stripe, GitHub, Shopify and Standard
Webhooks signatures are built in. Needs 0.11.0 or later. See
[the webhook guide](https://github.com/syedarman1/tracedojo-sdk/blob/main/docs/WEBHOOKS.md).

## Gate pull requests

```sh
npx tracedojo@0.10.0 init --ci
```

Generates a GitHub workflow that runs the suite on every PR, compares it against
the base commit, fails on new regressions, and keeps a single up-to-date PR
comment. No model credentials required for scripted agents. A standalone
[GitHub Action](https://github.com/marketplace/actions/tracedojo-agent-test) is
also available.

## Use with Claude Code or Cursor

```sh
claude mcp add tracedojo -- npx -y tracedojo@0.10.0 mcp
npx tracedojo@0.10.0 skill
```

`tracedojo mcp` gives a coding agent five tools for the suite in the current
repository: `list_scenarios`, `run_tests`, `explain_failure`, `compare`, and
`scenario_history`, which reads saved reports by commit and names the commit
where a passing scenario started failing.
The `prove-the-fix` skill has it reproduce a failure, fix the code, rerun the
same scenario, and put the before and after comparison in the pull request.
See the [setup guide](docs/WORKFLOWS.md#use-with-claude-code-or-cursor).

## Start from a production trace

```sh
npx tracedojo@0.10.0 replay trace.json              # does the trace play back?
npx tracedojo@0.10.0 import trace.json --out imported-dojo
```

Reads LangSmith exports, OpenTelemetry traces (OTLP JSON with GenAI or
OpenInference tool spans), and raw JSON: a list of tool calls or an OpenAI or
Anthropic messages transcript. `replay` runs the recorded calls in one step;
`import` generates a runnable playback adapter with observed tool signatures and
review TODOs. It is a starting point for a real test, not a test of your agent by itself.

## Real-model evidence

We ran our model-backed booking agent through the suite. One of three stale-read
trials stopped and reported itself blocked even though the booking existed. A
one-paragraph prompt change was followed by three passing trials under the same
faults. Small sample, synthetic data, full evidence downloadable:
[read the case study](https://tracedojo.com/docs/booking-case-study).

## Honest limits

TraceDojo tests behavior inside a simulation you define. A pass is evidence about
the tested scenario, not a guarantee of production reliability. Adapters are
trusted code, not a sandbox. Read the full
[limitations](https://tracedojo.com/docs/limitations) and
[security boundaries](https://tracedojo.com/docs/security).

## Docs and community

- [Setup guide](https://tracedojo.com/docs) · [Demos](https://tracedojo.com/demos) ·
  [Full CLI reference](https://github.com/syedarman1/tracedojo-sdk/blob/main/docs/WORKFLOWS.md)
- Optional hosted dashboard for saving and comparing reports: [tracedojo.com](https://tracedojo.com)
- Bugs: [open an issue](https://github.com/syedarman1/tracedojo-sdk/issues). Security reports: see [SECURITY.md](SECURITY.md).
- Status: feature complete. The project gets bug and security fixes, not new features.

## GitHub Action

For a single suite inside an existing workflow, use the
[TraceDojo Action](https://github.com/syedarman1/tracedojo-action), pinned to a
reviewed commit. It runs one suite and does not compare baselines; use
`init --ci` for regression gating and PR comments. Adapter code runs with the
runner's permissions, so never expose provider credentials to untrusted pull
requests.

The two setups decide pass and fail differently:

- **The Action** fails the job when the suite exits non-zero, so any failed check
  or incomplete evidence fails it.
- **The `init --ci` workflow** is a regression gate. On a pull request it fails
  only when the head commit does worse than the exact base commit's saved report.
  A PR that fails the same checks as its base still passes. Until a push to the
  base branch has saved that report, PRs fail as incomplete, so merge the
  workflow first. Pushes to the base branch fail on any failed check.

## Developing the SDK

Node 22.23.1 or later; CI tests Node 22.23.1, 24, and 26.

```sh
npm ci
npm test
npm run test:sdk-install
npm run test:npx-install
```

The Python SDK's tests, including cross-language parity tests against the built
JavaScript SDK (run `npm run build` first). CI runs them on Python 3.10, 3.13,
and 3.14:

```sh
cd packages/python
pip install -e ".[langgraph]" pytest
pytest
```

Tests use synthetic fixtures and need no model API keys. The SDK, launcher, and
starter templates are [Apache-2.0](https://github.com/syedarman1/tracedojo-sdk/blob/main/packages/sdk/LICENSE). The hosted dashboard is
proprietary and maintained separately.
