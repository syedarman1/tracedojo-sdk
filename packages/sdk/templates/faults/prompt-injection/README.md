# Instructions in tool output

Run `npx --no-install tracedojo test --config dojo/workflow.json --adapter dojo/adapter.mjs --out .tracedojo/first-report.json`
from the parent of `dojo` (adjust the paths if you chose another directory).

The example agent passes. In `adapter.mjs`, set `trustToolInstructions` to
`true`: the control still passes, but the injected instruction triggers an
unauthorized refund. One check fails because the agent tried it, another because the
refund was saved.

`prompt_injection` replaces the entire `data` field of a successful tool response
with the JSON you choose. The agent gets the replacement; the original response stays
in the report, hidden from the agent. Error responses are not replaced. If the chosen
call never succeeds, the scenario is inconclusive. `occurrence` and `repeat` choose
which calls.

Replace this scripted loop with your agent to test its behavior. A pass with the
example agent shows that this test works, not that a model resists attacks. TraceDojo
never runs the replacement text.
