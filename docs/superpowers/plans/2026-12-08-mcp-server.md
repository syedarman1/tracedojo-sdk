# TraceDojo MCP Server Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `tracedojo mcp` exposes list_scenarios, run_tests, explain_failure and compare to coding agents over stdio, plus a "prove the fix" Claude Code skill.

**Architecture:** A hand-rolled stdio JSON-RPC server in `packages/sdk/src/mcp/` reusing `LineChannel` from `src/proxy/mcp.ts`. `run_tests` spawns the existing CLI (`process.execPath dist/cli.js test ...`) as a child process for every run, so edited adapter and agent code is reloaded and customer output never reaches the MCP stdout. Read-only tools (list, explain, compare) run in-process on parsed JSON.

**Tech Stack:** TypeScript (NodeNext, strict), zod 4.6.7, node:test via tsx. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-08-mcp-server-design.md`

## Global Constraints

- Node `>=22.23.1`; the only runtime dependency stays `zod`.
- Every new source file starts with the SPDX Apache-2.0 header and `Copyright 2026 Syed Arman`.
- Every run writes a new report; open outputs with flag `"wx"` and mode `0o600`, never overwrite.
- Nothing except MCP protocol lines is written to stdout while `tracedojo mcp` runs; diagnostics go to stderr.
- `trials` must be an integer from 1 to 20.
- Every path a tool accepts must resolve inside `process.cwd()`.
- No tool writes or edits `workflow.json`, adapters, or checks.
- Never print schema validation errors (they can contain customer inputs); use the CLI's safe-message pattern.

## Review Focus

- Claude edits the adapter, then calls run_tests again: the new code must run (child process per run). Test: `run_tests reloads an edited adapter`.
- A path like `../../etc/passwd` or an absolute path outside cwd passed to explain_failure/compare: refuse with a tool error, read nothing. Test: `rejects paths outside the working directory`.
- The adapter prints to stdout (console.log): MCP stream must stay valid JSON lines. Test: `adapter console output does not corrupt the protocol`.
- Unknown scenario id in run_tests `scenarios`: tool error naming the unknown id, no run started, no report file. Test: `unknown scenario id is refused before running`.
- compare with a missing candidate file: return the CLI's incomplete classification (3), not a crash. Test: `compare reports incomplete when a file is missing`.

---

### Task 1: `--scenarios` filter on `tracedojo test`

**Files:**
- Modify: `packages/sdk/src/cli.ts` (parseArgs options, `test` validation block near line 407, help text near line 48)
- Test: `tests/workflow-scenario-filter.test.ts`

**Interfaces:**
- Produces: CLI flag `--scenarios a,b` for `test`; runs only those scenarios (the no-fault control still runs). Unknown id → exit 2 with message `Unknown scenario: <id>.` and no report file left behind.

- [ ] **Step 1: Write failing tests** using `tracedojo init --out <tmp>/dojo` then `test --scenarios <first id>`: `filters to the named scenarios` asserts `batch.planned` equals trials × 1 and every `runs[].scenario.id` is that id; `unknown scenario id is refused before running` asserts exit 2, stderr includes `Unknown scenario: nope.`, and the `--out` file does not exist.
- [ ] **Step 2:** Run `npm test -- tests/workflow-scenario-filter.test.ts` from repo root. Expected: FAIL.
- [ ] **Step 3:** After `parseWorkflow`, split `values.scenarios` on `,`, trim, check each against `workflow.scenarios[].id`, then replace `workflow.scenarios` with the filtered list (order from the config). Add the flag to help text.
- [ ] **Step 4:** Run the test file. Expected: PASS. Run full `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit `Add a --scenarios filter to tracedojo test`.

### Task 2: Report explanation

**Files:**
- Create: `packages/sdk/src/mcp/explain.ts`
- Test: `tests/mcp-explain.test.ts`

**Interfaces:**
- Produces: `explainFailures(batchInput: unknown, scenarioId?: string): string` — parses with `workflowBatchSchema`; Markdown. For each failed/inconclusive run (control attempts first, then `runs`, filtered by scenario when given): heading `### <scenario id>, trial <n>: <status>`, the fault type and whether it triggered, each failed assertion as `- <label>: <detail>` with `expected`/`actual` JSON when present, then `What the agent saw:` (events with `visibility: 'agent'` of kind `tool_result`, `fault`, `completion`, detail truncated to 300 chars, max 10) and `What changed:` (events of kind `mutation`, max 10). If none failed: `All <n> runs passed.` Unknown scenario id → throws `Error("No runs for scenario <id> in this report.")`.

- [ ] **Step 1: Write failing tests** with a batch produced by running the init starter with the broken adapter from README (`operationKey: String(attempt)`): `explains the lost confirmation duplicate` asserts output contains the `lost-confirmation` heading, `What changed:` and a failed check label; `all passing report says so` on the fixed adapter asserts `All` and `runs passed.`; `unknown scenario throws`.
- [ ] **Step 2:** Run. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement as specified.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `Explain failing runs in a report`.

### Task 3: MCP tools

**Files:**
- Create: `packages/sdk/src/mcp/tools.ts`
- Test: `tests/mcp-tools.test.ts`

**Interfaces:**
- Consumes: `explainFailures` (Task 2), `compareWorkflowBatches`, `comparisonExitCode`, `comparisonSummary` from `src/compare.ts`, `parseWorkflow`, `workflowSummary`.
- Produces:
  - `interface McpOptions { cwd: string; config: string; adapter: string; outDir: string; cliPath: string }` (config/adapter/outDir relative to cwd; defaults `dojo/workflow.json`, `dojo/adapter.mjs`, `.tracedojo/mcp`).
  - `interface ToolDef { name: string; description: string; inputSchema: Record<string, unknown> }`
  - `const toolDefs: ToolDef[]` (the four tools, JSON Schema inputs: run_tests `{scenarios?: string[], trials?: integer 1–20}`; explain_failure `{report: string, scenario?: string}`; compare `{base: string, candidate: string}`; list_scenarios `{}`).
  - `callTool(name: string, args: unknown, options: McpOptions, signal?: AbortSignal): Promise<{ text: string; isError: boolean }>`
  - `insideCwd(cwd: string, path: string): string` — resolved path or throws `Error("Paths must stay inside <cwd>.")`.
- run_tests: spawn `[cliPath, 'test', '--config', config, '--adapter', adapter, '--trials', n, '--out', <outDir>/<ISO time>-<uuid8>.json, '--summary', same path .md, ...(scenarios ? ['--scenarios', joined] : [])]` with `cwd`, stdio `['ignore','pipe','pipe']`; exit 0/1 → text `Report: <relative path>\n\n<summary file contents>`, isError false; exit 2 → isError true with stderr (last 2000 chars). Abort on `signal` kills the child.
- list_scenarios: `- <id> (<fault.type> on <fault.tool or "any">): <title>` per scenario, plus task line.
- compare: missing file → passes `undefined` (so result is incomplete); text = `Result: <better or same | worse | incomplete> (exit <code>)\n\n<summary>`.

- [ ] **Step 1: Write failing tests** in a temp starter repo (use `init`): `lists the starter scenarios`, `run_tests writes a new report and summary` (two calls → two distinct files), `run_tests reloads an edited adapter` (run fixed → passes; edit adapter to broken key → rerun text shows a failing scenario), `rejects paths outside the working directory` (`../x.json` and `/etc/hosts`), `compare reports incomplete when a file is missing`, `compare shows the fix` (broken report as base, fixed as candidate → exit 0 text).
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `Add TraceDojo MCP tools`.

### Task 4: Stdio server and `tracedojo mcp`

**Files:**
- Create: `packages/sdk/src/mcp/server.ts`
- Modify: `packages/sdk/src/cli.ts` (dispatch `mcp` before the generic positional checks; help text)
- Test: `tests/mcp-server.test.ts`

**Interfaces:**
- Consumes: `LineChannel` from `src/proxy/mcp.ts`, `toolDefs`, `callTool`, `McpOptions`.
- Produces: `serveMcp(options: McpOptions, input = process.stdin, output = process.stdout): Promise<void>` (resolves when input closes). Handles `initialize` (echo client `protocolVersion` if one of `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`, else `2025-06-18`; `capabilities: { tools: {} }`; `serverInfo: { name: 'tracedojo', version: <package version> }`; `instructions` one sentence), `notifications/initialized` (ignore), `ping`, `tools/list`, `tools/call` (result `{ content: [{type:'text', text}], isError }`), `notifications/cancelled` (abort that request's signal). Unknown method with an id → JSON-RPC error `-32601`. Unknown tool → `-32602`.
- CLI: `tracedojo mcp [--config] [--adapter] [--out-dir]`; must not print anything to stdout itself; `cliPath` = `fileURLToPath(import.meta.url)` of `cli.js`.

- [ ] **Step 1: Write failing tests** spawning `node packages/sdk/dist/cli.js mcp` in a temp starter repo and speaking newline JSON: `initializes and lists four tools`, `calls list_scenarios`, `adapter console output does not corrupt the protocol` (adapter adds `console.log('noise')`; every stdout line parses as JSON-RPC after a run_tests call), `unknown method returns -32601`.
- [ ] **Step 2:** `npm test -- tests/mcp-server.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run file, then full `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit `Serve TraceDojo tools over MCP with tracedojo mcp`.

### Task 5: Prove-the-fix skill and docs

**Files:**
- Create: `packages/sdk/skills/prove-the-fix/SKILL.md`
- Modify: `packages/sdk/package.json` (`files` adds `"skills"`), `packages/sdk/src/cli.ts` (`tracedojo skill --out <dir>` copies SKILL.md to `<dir>/SKILL.md`, default `.claude/skills/prove-the-fix`, `wx` so it never overwrites), `README.md`, `docs/WORKFLOWS.md` (an "Use with Claude Code or Cursor" section: `claude mcp add tracedojo -- npx tracedojo mcp`, Cursor `mcp.json` snippet, `npx tracedojo skill`)
- Test: `tests/mcp-skill.test.ts`

**Skill content (exact loop):** 1) `list_scenarios`; 2) `run_tests` on the relevant scenario with trials 5 and keep the report path as the base; 3) `explain_failure`; 4) fix the agent or tool code, never `dojo/workflow.json` or checks; 5) `run_tests` with the same scenarios and trials; 6) `compare` base vs new; 7) only call it fixed when compare says better or same and the scenario passes; paste the compare text into the PR description. Frontmatter `name: prove-the-fix`, description triggering on fixing agent tool-failure bugs, duplicate writes, retries.

- [ ] **Step 1: Write failing tests:** `skill installs and refuses to overwrite` (second run exits 2, file unchanged); `package ships the skill` (`npm pack --dry-run --json` in `packages/sdk` lists `skills/prove-the-fix/SKILL.md`).
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement and write docs.
- [ ] **Step 4:** Run full `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit `Ship the prove-the-fix skill and MCP setup docs`.
