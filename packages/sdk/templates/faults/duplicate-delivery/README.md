# One request delivered twice

Run `npx --no-install tracedojo test --config dojo/workflow.json --adapter dojo/adapter.mjs --out .tracedojo/first-report.json`
from the parent of `dojo` (adjust paths for your chosen directory).

The example agent passes. Set `deduplicate = false` in `adapter.mjs`: the
control still passes, but duplicate delivery credits 1000 cents instead of 500.
Set it back to `true` to see the fix. This tests the service as well as the agent: a
service that ignores a request it has already handled is called idempotent.

`duplicate_delivery` requires a write tool. The chosen call runs the tool twice, one
after the other, with the same arguments. The second run happens even if the first
returns an error. The agent gets only the first response, after both finish. A tool
that throws, a bad result, or cancellation stops the trial and keeps what was recorded
so far. This is an immediate repeat, not requests arriving out of order or at the
same time.

`delivery` events, hidden from the agent, record each run of the tool, next to the
agent's single `tool_call`. Every saved change is recorded as a `mutation`; a repeat
the service ignored has none. Never call a real payment service here.
