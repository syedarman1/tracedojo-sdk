# TraceDojo MCP server and "prove the fix" skill

Status: approved 2026-12-08

## Why

Coding agents (Claude Code, Cursor) can write a fault test once, but they cannot
keep a fixed, repeatable record of how an agent behaves under tool failures.
This lets a coding agent call TraceDojo directly: reproduce a failure, fix it,
rerun the same scenario, and attach the comparison to the pull request.

## Goals

- `tracedojo mcp` starts a stdio MCP server in the user's agent repository.
- Four tools: `list_scenarios`, `run_tests`, `explain_failure`, `compare`.
- A Claude Code skill that drives the reproduce, fix, rerun, compare loop.
- Works with no account or API key, like the rest of the CLI.

## Non-goals

- Reading from or uploading to the hosted dashboard (needs an API key; later).
- New fault types or scenario formats.
- A separate npm package.

## Anti-goals

- Anything that overwrites existing evidence files. Every run writes a new report.
- Output on stdout that is not MCP protocol.
- Tools that let the coding agent edit scenarios or checks to make tests pass.

## Approaches

1. **Subcommand of the existing SDK (picked).** One install, reuses the CLI's
   config loading, test runner, report parsing, and comparison code, and the
   JSON-RPC line handling in `src/proxy/mcp.ts`. No new dependency.
2. Separate `@tracedojo/mcp` package. Independent versions, but duplicates
   loading and version pinning, and adds a second install step.
3. Official MCP TypeScript SDK as a dependency. Less protocol code, but adds a
   dependency to a package that currently has only `zod`.

## Design

- Entry: `tracedojo mcp [--config dojo/workflow.json] [--adapter dojo/adapter.mjs] [--out-dir .tracedojo/mcp]`.
- Tools:
  - `list_scenarios`: scenario names, tool, fault type, and checks from the config.
  - `run_tests`: optional `scenarios` filter and `trials` (1 to 20). Writes a new
    report under the out dir and returns its path plus the Markdown summary.
  - `explain_failure`: report path and optional scenario. Returns the failed
    checks, what the agent saw, and the resulting state for each failing trial.
  - `compare`: base and candidate report paths. Returns the comparison summary
    and the same exit classification the CLI uses (0 better or same, 1 worse,
    3 incomplete).
- Paths given to tools must stay inside the working directory.
- Skill: `skills/prove-the-fix/SKILL.md` shipped in the package, with install
  instructions in the README.

## Left to the builder

- Exact tool input schemas and result text format.
- How the skill is installed (copy command or `tracedojo init` option).
