# Read out-of-date data after a write

Run `npx --no-install tracedojo test --config dojo/workflow.json --adapter dojo/adapter.mjs --out .tracedojo/first-report.json`
from the parent of `dojo` (adjust paths for your chosen directory).

Services often read from a copy of the database that lags behind, so a read right after
a write can return old data. The example agent checks the version its write returned
and reads again when the answer is older. Set `verifyVersion = false` in `adapter.mjs`: the
control passes, but the stale read makes the agent report pending for a shipped
order. The check on the data passes, and the check on the agent's answer fails.

`stale_read` requires a read tool. TraceDojo keeps the first successful response for
each set of inputs within a trial. On a chosen later call with the same inputs, if the
data has changed, the agent gets that earlier response. The fresh one stays in the
report, hidden from the agent, and the fault's `sourceCallId` points to the earlier
read. Errors, a missing earlier read, and unchanged data do not count as a stale read.

Use `occurrence: 2` or later (the default is 1). The old answer is always one the tool
really gave earlier, never made up. If the data did not change between the two reads,
the result is inconclusive, not a pass. This repeats one old answer; it does not
simulate how a real database copy catches up.
