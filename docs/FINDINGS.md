# What the retry check found on real servers

Two outside test runs, on two open-source MCP servers that TraceDojo's author
did not write. In both, the tester started from an empty folder with only the
public docs, picked the server, and then replayed every result by hand without
TraceDojo to see whether it was real.

| Server                                                                                                                       | Language and store | Retried writes that applied twice | Correct passes | False alarms |
| ---------------------------------------------------------------------------------------------------------------------------- | ------------------ | --------------------------------- | -------------- | ------------ |
| [tasks-mcp at 99702d3](https://github.com/cristhian-bot0/tasks-mcp/tree/99702d392d7c5266dce2df402153a57e0b6e2e71)             | SQLite             | 4                                 | not tested     | 0            |
| [agent-gantt-mcp at 144c7d7](https://github.com/TobiasCoding/agent-gantt-mcp/tree/144c7d7cc7d30d065e551df7b94f3a10c0451cb6) | Python, SQLite     | 6                                 | 6              | 0            |

Ten retried writes applied twice, and every one was confirmed by reading the
database directly. None of the reported failures was wrong.

## What these numbers do and do not say

- **They are retry hazards, not broken promises.** Neither server documents
  that it dedupes a call sent without a key. A client that resends after a lost
  reply gets a second row. Whether that is a bug depends on what the server
  means to guarantee.
- **Two servers is a small sample.** Both were picked because they had write
  tools and a database that was easy to reset. This is not a survey of MCP
  servers.
- **The tester was an AI coding agent** (OpenAI Codex), told to act as a
  developer who maintains an MCP server and to follow the docs exactly. No
  human outside the project has run this yet.
- **A short handwritten script finds the same thing.** Asked what TraceDojo
  found beyond a ten-minute script, the second tester answered "Nothing." What
  the tool saves is writing that script for each tool: the lost reply, the
  dropped connection, the reset between runs and the comparison.

## tasks-mcp

Run on 15 December 2026 with TraceDojo 0.9.1, over stdio, on a throwaway SQLite
database seeded with one task.

| Tool          | Lost reply    | Dropped connection | In the database                                  |
| ------------- | ------------- | ------------------ | ------------------------------------------------ |
| `create_task` | applied twice | applied twice      | One task became two with the same title          |
| `add_note`    | applied twice | applied twice      | One note became two with the same text           |

Neither tool takes an idempotency key. The server's own advice is to search
before creating.

## agent-gantt-mcp

Run on 16 December 2026 with TraceDojo 0.9.1, over stdio, from fresh seeds, with
every table read after each run.

| Write                            | Result  | In the database after one call, then after the retry |
| -------------------------------- | ------- | ---------------------------------------------------- |
| Create project, no key           | 2 fail  | 2 projects, then 3                                   |
| Create task, no key              | 2 fail  | 3 tasks, then 4                                      |
| Set task 1 to done, no key       | 2 fail  | Still done, but 3 events, then 4                     |
| The same three with a stable key | 6 pass  | No row changed on the resend                         |

The server's keys work: with a key, all three writes applied once.

## The pass that should not have been one

The third row above is the useful one. With a probe (the command that prints the
data to compare) that showed only the task's status, the same unkeyed update **passed**: the status was still "done".
The duplicate was a second row in the events table, which that probe never
printed. The tester decided not to block merges on this check until the probe
covered both records and events.

Two changes in 0.10.0 come from this:

- `"state": { "sqlite": "app.db" }` reads every table, so there is no probe to
  write too narrowly.
- A pass now says what it looked at: every table for a SQLite state, or the
  top-level names a custom probe printed, with "A write anywhere else is not
  seen."

## Run it on your own server

```sh
npx tracedojo@0.10.0 server demo
```

Then follow [Test your MCP server](WORKFLOWS.md#test-your-mcp-server). Use a
test database, never production: the check writes to it and resets it.
