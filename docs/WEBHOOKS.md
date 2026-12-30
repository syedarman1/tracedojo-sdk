<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright 2026 Syed Arman -->

# Check that a repeated webhook counts once

Stripe and other providers can send the same webhook more than once, and they do
not promise to send events in order. An app that adds credits on every delivery
gives them away twice. An app that saves whatever status arrived last can bring
a canceled subscription back.

`tracedojo webhook retry` sends your running app its webhooks once, then in the
ways providers repeat and reorder them, and compares your real database each
time. It needs 0.11.0 or later, Node.js 22.23.1 or later, and no Stripe account.

## See it first

```sh
npm install --save-dev --save-exact @tracedojo/sdk@0.11.0
npx tracedojo@0.11.0 webhook demo
```

A small app sells 100 credits. The buggy one fails and the fixed one passes:

```text
FAIL         buy 100 credits: sent twice
  Delivered once, /users/*/credits was 100. Sent twice, it was 200.
```

## Check your app

**Use a test database. The check resets it before every run.**

1. Start your app locally, with a test webhook secret.
2. Save this as `webhook.json`:

```json
{
  "schemaVersion": "webhook/1",
  "id": "my-app",
  "url": "http://127.0.0.1:3000/api/stripe/webhook",
  "sign": { "type": "stripe", "secret": "${STRIPE_WEBHOOK_SECRET}" },
  "state": { "sqlite": "app.db" },
  "flows": [
    { "name": "buy credits", "events": [{ "file": "paid.json" }] },
    { "name": "cancel", "events": [{ "file": "active.json" }, { "file": "canceled.json" }] }
  ]
}
```

3. Save each event as the JSON your provider sends. For Stripe, copy a test event
   from the Dashboard, or run `stripe events retrieve evt_...`. Change its
   customer or user ID to one in your test database.
4. Run it:

```sh
npx tracedojo@0.11.0 webhook retry webhook.json
```

`${NAME}` is read from your environment. Add `--out report.json` to save the
report. It holds your test data but never the secret. An existing file is never
overwritten.

Exit codes: 0 every case passed, 1 any failed, 2 bad config, 3 nothing failed but
something could not be judged. To run it in CI, start your app first and then run
the same command.

## Save results and get alerts

On a Solo or Team plan, TraceDojo keeps each result and posts to Slack or your
own URL when a case that was fine starts failing. The check itself stays free.

```sh
npx tracedojo@0.11.0 webhook retry webhook.json --out webhook-result.json
npx tracedojo@0.11.0 upload webhook-result.json --url https://tracedojo.com --project PROJECT_ID
```

Set `TRACEDOJO_UPLOAD_TOKEN` to an upload token from the project's settings. In
CI, let the upload run even when the check fails, or the failure is never saved.
On GitHub Actions that is `if: always()` on the upload step.

Only each case's name, verdict and reason are uploaded. Your database rows and
the events you sent stay in the local file. A reason does name the values that
were wrong, such as `credits was 100`. The same `upload` command takes a report
from `server scan` or `server retry`.

## What it sends

Every case starts from a fresh reset, and is compared with one normal delivery.

| Case                     | What happens                                                                     | Typical bug                                           |
| ------------------------ | -------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `sent twice`             | The last event arrives again                                                     | No dedupe                                             |
| `three at once`          | The last event arrives three times at the same moment                            | Looks for the payment, then saves it, in two steps    |
| `new event, same object` | A second event, with its own ID, for the same payment. Stripe only               | Dedupes on the event ID, not the payment              |
| `newest first`           | The last event arrives before the others. Only when a flow has two or more       | An old event overwrites a newer status                |

The Stripe cases follow
[Stripe's own guidance](https://docs.stripe.com/webhooks#best-practices): events
can repeat, can arrive out of order, and sometimes two separate events are sent
for one change.

Any answer but a 2xx is sent again, up to three more times, as a provider would.

## Your database

A SQLite file needs no setup beyond its path. TraceDojo reads every table, and
puts the file back as it found it at the end.

For any other database, give two commands. `reset` puts the test data back, and
`probe` prints one JSON object of at most 100 KB:

```json
"state": {
  "reset": ["psql", "shop_test", "-qf", "reset.sql"],
  "probe": ["psql", "shop_test", "-Atc", "select json_build_object('users', (select json_agg(u) from users u), 'payments', (select json_agg(p) from payments p))"]
}
```

Print every table the webhook can write to. A write the probe does not show is
not checked.

## Reading the result

Text, numbers and list lengths all count, and rows are compared in any order.
The normal delivery is made twice, and whatever differs between those two runs,
such as a timestamp or a random ID, is left out. A pass names what was left out.

**Inconclusive** means the check cannot tell, and says why. It is never a pass:

- **Rows that hold the event ID.** A second row is right in a log of deliveries
  and wrong in a list of credits. Say which: add its path to `ignore` or to
  `compare` on that flow, such as `"ignore": ["/webhook_logs"]`.
- **One delivery changed nothing.** The event probably does not match a user or
  order in your test database.
- **Two identical runs ended differently.** The app remembers something outside
  the database, such as in memory or Redis. Make `state.reset` clear it.

## Other settings

- `sign.type`: `stripe`, `github`, `shopify`, `standard-webhooks`, or `none`.
  Give any other header a provider sends on the event, such as
  `{ "file": "push.json", "headers": { "x-github-event": "push" } }`.
- `settleMs` (default 500): how long the state must stay the same before it is
  read. Raise it if a queue does the work.
- `timeoutMs` (default 10000): how long one delivery, or the work it starts, may take.
- `allowRemote`: needed to send to anything but this machine. Only for a test
  deployment, never production. Live-mode Stripe events are refused.

## What a pass does not say

- It covers the events you gave it, not every event your provider sends.
- It does not stop your app halfway through a delivery. An app that saves the
  payment, crashes, and never adds the credits will pass.
- Emails and calls to other services are not seen unless your state records them.
- Each run sends a new event ID. An app that fetches the event back from Stripe by
  ID will not find it, and the check is inconclusive.
