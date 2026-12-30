---
name: prove-the-fix
description: Use when fixing an AI agent bug that shows up under tool failures, such as duplicate writes after a timeout or lost confirmation, unsafe retries, wrong records, or an agent claiming success it did not get. Reproduces the failure with TraceDojo, fixes it, and proves the fix with a before and after comparison. Requires the tracedojo MCP server.
---

# Prove the fix

Use the `tracedojo` MCP tools to show the bug, fix it, and prove the fix with
the same scenario before and after. A fix is not done until `compare` says so.

1. Call `list_scenarios`. Pick the scenario that matches the bug. If none
   matches, stop and tell the user which scenario is missing; do not invent one.
2. Call `run_tests` with that scenario and `trials: 5`. Keep the `Report:` path.
   This is the base. If it already passes, say the failure did not reproduce
   and ask before changing code.
   If the scenario used to pass, call `scenario_history` with it. When it names
   the commit or range where the failure began, read that diff first.
3. Call `explain_failure` with the base report and scenario. Read what the
   agent saw against what its tools actually changed. Find the cause there,
   such as a new operation key per retry or trusting a response that never
   arrived.
4. Fix the agent or tool code. Never edit `dojo/workflow.json`, its checks, or
   its scenarios to make a run pass. Changing the test is not a fix.
5. Call `run_tests` again with the same scenario and the same trials. Keep
   the new `Report:` path. This is the candidate.
6. Call `compare` with the base and candidate.
7. Call it fixed only when `compare` says `better or same` and the candidate
   shows `Result: passed`. Otherwise go back to step 3.
   `Result: incomplete` is not a pass. It means the control (the run with
   no fault) failed, so the agent is broken even when nothing goes wrong, or a trial
   never reached the fault.
   Call `explain_failure` on that report before changing anything else.
8. Run every scenario once with `run_tests` and no `scenarios`, so the fix did
   not break another failure case.
9. Paste the `compare` result into the pull request description, with both
   report paths. Keep `.tracedojo/` out of Git.
