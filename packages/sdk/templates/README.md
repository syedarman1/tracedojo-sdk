# Your first TraceDojo workflow

This is a scripted booking agent with made-up data. It makes no model calls.
Run from your repository root, with `@tracedojo/sdk` installed:

```sh
npx --no-install tracedojo test --config dojo/workflow.json --adapter dojo/adapter.mjs --out .tracedojo/first-report.json
```

If you chose another directory, replace `dojo` in the command. Each run
saves a new report in `.tracedojo/reports/`. Add `.tracedojo/` to your repository's
`.gitignore`; reports can contain application data.

## Reproduce a bug and protect the fix

The starter passes five failure scenarios. In `adapter.mjs`, inside the call to
`reserve_slot`, replace the `operationKey,` argument with
`operationKey: String(attempt),`. Run again with `--out .tracedojo/broken.json`.
Lost confirmation and a malformed response each leave two bookings, so the
command exits with code 1. Restore `operationKey,`, run with
`--out .tracedojo/fixed.json`, and compare those reports:

```sh
npx --no-install tracedojo compare --base .tracedojo/broken.json --candidate .tracedojo/fixed.json --out .tracedojo/comparison.json --summary .tracedojo/comparison.md
```

The [setup guide](https://tracedojo.com/docs) walks through the same steps.

Import each report on the TraceDojo Workflows page. Select lost confirmation
or the malformed response, open its failed check, and look at the events behind
it. Compare both failures with the fix.

## Connect your application

1. Replace `workflow.json` with your task, made-up starting data, checks, and tool
   failures. Scenario checks add to the top-level checks; use `skipChecks`
   to drop the ones a fault makes wrong, as the permission-revoked scenario does.
2. Replace `tools` with simulations of your own tools that keep their data in memory.
   Tools may be async, and the third argument's `signal` tells them when to stop.
   Each tool works on a copy of the data: a successful write is saved, and an error
   throws its changes away. Do not connect these tools to production services.
3. Replace `createAgent().run()` with your agent. Pass `context.task` to it and send
   **every** tool call through `context.call(name, args)`. Use `context.signal` for
   cancellation. Return `{ status, message, output? }`.
4. Keep conversation state inside `createAgent()` so every trial starts fresh.
   Update the agent version when changing its implementation.

Your adapter runs with your permissions, so it can use your environment and network.
Model calls you add may cost money. Time limits cannot stop code that never yields,
and this is not a sandbox.
LangChain tools can be wrapped with `@tracedojo/sdk/langchain`.

## Pull-request checks

If initialized with `--ci`, `.github/workflows/tracedojo.yml` runs this workflow
with three trials per fault. Commit your adapter, config, package manifest,
lockfile, and the SDK tarball if installed from a local archive. The SDK dependency
must install on a new machine; a link to a folder on your laptop will fail.

The PR job compares against the report for the exact base commit. It fails if anything
got worse or could not be compared. Older failures stay visible. Runs on the base
branch still require all checks to pass. Reports are kept for 30 days. Merge the
generated test/comment workflows and `.github/tracedojo/comment.cjs` to the
default branch first. A separate workflow keeps one PR comment up to date, using the
script from the default branch, not from the PR. If the base report is missing, rerun
the base branch's workflow. To block merges on this check, require it in branch
protection. Check who can see your repository and its saved reports before adding
private data. This setup needs no secrets. If you add paid model calls, never expose
their credentials to untrusted pull requests.

Exit codes: 0 passed, 1 failed checks, 2 invalid setup/input, 3 incomplete results.
Reports keep every trial. A check that improves does not cancel out one that newly fails.

Full setup: https://tracedojo.com/docs
