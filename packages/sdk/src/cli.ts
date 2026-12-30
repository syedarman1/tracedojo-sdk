#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { parseArgs } from "node:util";
import { mkdir, mkdtemp, open, readFile, rm, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import {
  runWorkflow,
  type Workflow,
  type WorkflowAdapter,
  type WorkflowBatch,
  type WorkflowReport,
} from "./index.js";
import {
  boundedJson,
  parseWorkflow,
  workflowExitCode,
  commitShaSchema,
} from "./schema.js";
import { sanitizeWorkflowBatch } from "./privacy.js";
import { parseProxyConfig } from "./proxy/config.js";
import { importTrace, traceFormats, type TraceFormat } from "./traces.js";
import { checkResult, uploadCheckResult } from "./check-upload.js";
import { uploadMessage, uploadWorkflowReports } from "./upload.js";
import { createStarter, modelStarterNeeds, packageResolves } from "./starter.js";
import { workflowSummary } from "./summary.js";
import { runDemo } from "./demo.js";
import { templateWorlds } from "./worlds.js";
import { faultPackIds } from "./fault-packs.js";
import { createTraceStarter } from "./langsmith-starter.js";
import { writeFaultMatrix, testFaultMatrix } from "./matrix-cli.js";
import type { MatrixOptions } from "./matrix.js";
import { runMatrixDiscover } from "./matrix-discover.js";
import { serveMcp } from "./mcp/server.js";
import { sdkVersion } from "./version.js";
import {
  loadModelScript,
  SCRIPTED_MODEL_LABEL,
  startScriptedModel,
  usedScriptedModel,
  withScriptedModel,
} from "./model/server.js";
import { explainFailures } from "./mcp/explain.js";
import { failureLine as lineFor } from "./failure-line.js";
import { describeIssues } from "./issues.js";
import { ZodError } from "zod";
import { connectStdio, DEFAULT_PROXY_PORT, runProxy } from "./proxy/run.js";
import { runServerCli } from "./server/cli.js";
import { runWebhookCli } from "./webhook/cli.js";
import {
  compareWorkflowBatches,
  comparisonExitCode,
  comparisonSummary,
} from "./compare.js";

const help = `TraceDojo — test your agent while its tools fail on purpose

  tracedojo demo
  tracedojo explain report.json                       # what failed, what the agent saw, what changed
  tracedojo model-stub --script model-script.json      # a stand-in model, no key needed
  tracedojo init --out dojo --ci
  tracedojo templates
  tracedojo init --template refunds --out dojo
  tracedojo init --template scripted-model --out dojo  # an OpenAI-client agent, no key
  tracedojo init --template stripe+slack --out dojo    # two services, one agent
  tracedojo init --template stripe --fault-pack --out dojo  # add Stripe's own failures
  tracedojo init --virtual-time --out dojo
  tracedojo test
  tracedojo matrix --out dojo/matrix.json
  tracedojo matrix --tools reserve_slot --faults timeout_after,duplicate_delivery --out dojo/matrix.json
  tracedojo matrix dojo/proxy.json --discover          # tools and faults from the live MCP servers
  tracedojo test-matrix dojo/matrix.json --adapter dojo/adapter.mjs --out matrix-reports
  tracedojo test --config dojo/workflow.json --adapter dojo/adapter.mjs --out dojo-report.json
  tracedojo proxy --config dojo/proxy.json --out proxy-report.json
  tracedojo proxy connect booking
  tracedojo server <init|scan|retry|demo>                  # check the MCP server side
  tracedojo webhook <retry|demo>                          # does a repeated webhook count once?
  tracedojo compare --base main-report.json --candidate pr-report.json --out comparison.json --summary comparison.md
  tracedojo import trace.json --out imported-dojo       # LangSmith, OpenTelemetry, or JSON
  tracedojo replay trace.json --out replay-report.json  # import and run in one step
  tracedojo mcp                                         # tools for Claude Code or Cursor
  tracedojo skill                                       # install the prove-the-fix skill
  tracedojo import trace.json --draft-only --out trace-draft.json
  tracedojo upload dojo-report.json --url https://tracedojo.com --project PROJECT_UUID

Uploads use TRACEDOJO_UPLOAD_TOKEN from your environment; credentials stay local.

test first runs your agent with no fault (the control), then runs every scenario.
  --trials How many times to run each scenario, 1–20 (default 1)
  --out    New JSON file; a saved report is never overwritten
           Default: .tracedojo/reports/<unique-id>.json
  --summary  Optional new Markdown summary file for CI
  --commit   Full lowercase Git SHA to label test/test-matrix reports for trends
  --scenarios  Optional comma-separated scenario IDs to run (default: all)

proxy tests an unmodified agent process against its real MCP servers and model
APIs. It starts the agent once per trial, causes the scenario's fault in MCP
tool calls or model requests, and reads your real data with your probe command
(a command you write that prints the current data as JSON).
  --config  proxy/1 file (default dojo/proxy.json); --trials, --out, --summary,
            --commit as for test; --port local listener (default 7357)
proxy connect <server> is the MCP server command to put in your agent's MCP
config; it pipes stdio to the running proxy. HTTP MCP clients can use
http://127.0.0.1:<port>/mcp/<server> instead. Model SDKs read OPENAI_BASE_URL
and ANTHROPIC_BASE_URL, which the proxy sets for the agent process.

matrix reads which of your tools read and which write, then generates test files
you can edit. It does not run an agent.
  --config  Task, starting state, checks, and optional existing scenarios
  --tools   Optional comma-separated tool names (default: every declared tool)
  --faults  Optional comma-separated fault types; stale_read only runs if you list it
matrix proxy.json --discover lists tools from the config's real MCP servers
(tools/list only), takes kinds from readOnlyHint (no hint means write), and
writes a NEW proxy config next to it (default proxy.matrix.json) with up to 10
scenarios. --tools and --faults filter; cases that do not fit are listed.
test-matrix saves one report per tool plus index.json in a NEW directory.
Review the generated scenarios and expected results before running an adapter that
calls a paid model.

init --fault-pack adds the template's fault pack: service-specific errors such
as Stripe 429 lock_timeout or Postgres 40001, after the eight standard scenarios.
Packs ship for: ${faultPackIds.join(", ")}.

init --ci adds GitHub workflows under .github/ that run the tests and comment on PRs.
Existing files are never overwritten. Merge this setup to the default branch first.
Install the SDK in your npm project and commit its lockfile before enabling CI.

The adapter is your own JavaScript file (.mjs/.js) that connects your agent and its
simulated tools to TraceDojo. It runs with your permissions, so it can use your
environment and network. Simulated tools may be async and must change only the copy
of the data they are given. Time limits cannot stop code that never yields. Model
API calls in your adapter may cost money; the example agent makes none.

import reads one trace (a recording of an agent run) and creates a starter test that
plays the recorded tool calls back, with TODOs to finish. A recorded result is not
proof that it was right. Review the task, starting data, tools, and checks.
  --format     auto (default), langsmith, otel (OTLP JSON or JSON Lines), or json
               (a calls array, or an OpenAI or Anthropic messages transcript)
  --draft-only Write a JSON draft to review instead of a starter test
import-langsmith is import --format langsmith.

replay imports a trace and plays it back with no setup: once with no fault, then
with a timeout on the first call, which passes when the playback reports it.
  --format  as for import; --out, --summary, --commit as for test
  --dojo    Keep the starter test in this new directory (default: a temporary one)

Exit codes: 0 pass, 1 failed checks, 2 invalid input, 3 incomplete
(something did not run or could not be tested, so there is no pass or fail).
demo exits 0 when it shows both the expected failure and the working fix.
`;

async function readJson(file: string) {
  if ((await stat(file)).size > 5_000_000)
    throw new Error("JSON exceeds the 5 MB limit.");
  const input: unknown = JSON.parse(await readFile(file, "utf8"));
  boundedJson(input);
  return input;
}

/** A trace file: one JSON document, or JSON Lines (an OTLP file exporter writes one per line). */
async function readTrace(file: string) {
  if ((await stat(file)).size > 5_000_000)
    throw new Error("JSON exceeds the 5 MB limit.");
  const text = await readFile(file, "utf8");
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    const lines = text.split("\n").filter((line) => line.trim());
    try {
      input = lines.map((line) => JSON.parse(line) as unknown);
    } catch {
      throw new Error("The trace is not JSON or JSON Lines.");
    }
    if (lines.length < 2)
      throw new Error("The trace is not JSON or JSON Lines.");
  }
  boundedJson(input);
  return input;
}

function traceFormat(value: string | undefined): TraceFormat {
  const format = (value ?? "auto") as TraceFormat;
  if (!traceFormats.includes(format))
    throw new Error("--format must be auto, langsmith, otel, or json.");
  return format;
}

async function main() {
  if (process.argv[2] === "server") {
    process.exitCode = await runServerCli(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === "webhook") {
    process.exitCode = await runWebhookCli(process.argv.slice(3));
    return;
  }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: "string" },
      adapter: { type: "string" },
      out: { type: "string" },
      trials: { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      url: { type: "string" },
      project: { type: "string" },
      ci: { type: "boolean" },
      summary: { type: "string" },
      template: { type: "string" },
      "draft-only": { type: "boolean" },
      base: { type: "string" },
      candidate: { type: "string" },
      "base-sha": { type: "string" },
      "head-sha": { type: "string" },
      "virtual-time": { type: "boolean" },
      "fault-pack": { type: "boolean" },
      tools: { type: "string" },
      faults: { type: "string" },
      discover: { type: "boolean" },
      commit: { type: "string" },
      port: { type: "string" },
      scenarios: { type: "string" },
      script: { type: "string" },
      "out-dir": { type: "string" },
      format: { type: "string" },
      dojo: { type: "string" },
    },
  });
  let command = positionals[0];
  if (command === "import-langsmith") {
    if (values.format !== undefined)
      throw new Error("import-langsmith reads LangSmith only. Use import --format.");
    command = "import";
    values.format = "langsmith";
  }
  if (values.version && !command) {
    console.log(`@tracedojo/sdk ${sdkVersion}`);
    return;
  }
  if (!command || values.help) {
    console.log(help);
    return;
  }
  if (command === "matrix" && values.discover) {
    await runMatrixDiscover(positionals, values);
    return;
  }
  if (command === "matrix" || command === "test-matrix") {
    const allowed =
      command === "matrix"
        ? ["config", "adapter", "out", "tools", "faults"]
        : ["adapter", "out", "trials", "commit"];
    if (
      positionals.length !== (command === "matrix" ? 1 : 2) ||
      Object.keys(values).some((key) => !allowed.includes(key))
    )
      throw new Error("Unsupported matrix arguments. See --help.");
    const input = await readJson(
      resolve(
        command === "matrix"
          ? (values.config ?? "dojo/workflow.json")
          : positionals[1]!,
      ),
    );
    const adapter = resolve(values.adapter ?? "dojo/adapter.mjs");
    if (!/\.(?:mjs|js)$/.test(adapter) || !(await stat(adapter)).isFile())
      throw new Error("--adapter must be a local .mjs or .js file.");
    if (command === "matrix") {
      const destination = resolve(
        values.out ?? `.tracedojo/matrices/${randomUUID()}.json`,
      );
      // test-matrix reads a suite's script path against the matrix file's folder,
      // so rewrite it from the config's folder to wherever the matrix is written.
      const script = (input as { model?: { script?: unknown } }).model?.script;
      if (typeof script === "string" && !isAbsolute(script))
        (input as { model: { script: string } }).model.script = relative(
          dirname(destination),
          resolve(dirname(resolve(values.config ?? "dojo/workflow.json")), script),
        );
      const matrix = await writeFaultMatrix(input, adapter, destination, {
        ...(values.tools !== undefined
          ? { tools: values.tools.split(",").map((tool) => tool.trim()) }
          : {}),
        ...(values.faults !== undefined
          ? {
              faults: values.faults
                .split(",")
                .map((fault) => fault.trim()) as MatrixOptions["faults"],
            }
          : {}),
      });
      console.log(
        `Generated tests for ${matrix.suites.length} tools, ${matrix.suites.reduce((count, suite) => count + suite.workflow.scenarios.length, 0)} scenarios. This did not run your agent or its tools, but loading the adapter does run its top-level code.`,
      );
      console.log(`Matrix: ${destination}`);
      console.log(
        "Review the expected results before running test-matrix. Your own scenarios stay in your source config. A generated case copies its check changes from your scenario with the same fault, and its skipChecks from the same kind of fault on another tool of that service. Prompt injection needs a payload you have reviewed. Stale reads run only if you ask for them, and need an earlier read to repeat.",
      );
    } else {
      const destination = resolve(
        values.out ?? `.tracedojo/matrix-reports/${randomUUID()}`,
      );
      const controller = new AbortController();
      const cancel = () => controller.abort();
      process.once("SIGINT", cancel);
      process.once("SIGTERM", cancel);
      try {
        const result = await testFaultMatrix(
          input,
          adapter,
          destination,
          Number(values.trials ?? 1),
          controller.signal,
          values.commit,
          dirname(resolve(positionals[1]!)),
        );
        for (const suite of result.suites)
          console.log(`${suite.tool}: ${suite.status}`);
        if (result.reason) console.log(result.reason);
        console.log(
          `Completed ${result.completed}/${result.planned} suites. Reports: ${destination}`,
        );
        process.exitCode = result.exitCode;
      } finally {
        process.removeListener("SIGINT", cancel);
        process.removeListener("SIGTERM", cancel);
      }
    }
    return;
  }
  if (command === "skill") {
    if (
      positionals.length !== 1 ||
      Object.keys(values).some((key) => key !== "out")
    )
      throw new Error("Use: tracedojo skill [--out .claude/skills/prove-the-fix]");
    const destination = resolve(
      values.out ?? ".claude/skills/prove-the-fix",
      "SKILL.md",
    );
    const text = await readFile(
      new URL("../skills/prove-the-fix/SKILL.md", import.meta.url),
      "utf8",
    );
    await mkdir(dirname(destination), { recursive: true });
    const file = await open(destination, "wx", 0o644).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new Error(
        `${relative(process.cwd(), destination)} already exists. Delete it or pass --out.`,
      );
    });
    try {
      await file.writeFile(text);
    } finally {
      await file.close();
    }
    console.log(
      `Saved the prove-the-fix skill to ${relative(process.cwd(), destination)}.`,
    );
    return;
  }
  if (command === "model-stub") {
    if (
      positionals.length !== 1 ||
      !values.script ||
      Object.keys(values).some((key) => !["script", "port"].includes(key))
    )
      throw new Error("Use: tracedojo model-stub --script model-script.json [--port N]");
    const port = values.port === undefined ? 0 : Number(values.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535)
      throw new Error("--port must be a whole number from 0 to 65535.");
    const model = await startScriptedModel(await loadModelScript(resolve(values.script)), { port });
    console.log(`OPENAI_BASE_URL=${model.url}/v1\nANTHROPIC_BASE_URL=${model.url}`);
    console.error("Scripted model running. It tests your agent's code, not a real model's judgment. Press Ctrl-C to stop.");
    await new Promise<void>((done) => {
      process.once("SIGINT", done);
      process.once("SIGTERM", done);
    });
    await model.close();
    return;
  }
  if (command === "mcp") {
    if (
      positionals.length !== 1 ||
      Object.keys(values).some(
        (key) => !["config", "adapter", "out-dir"].includes(key),
      )
    )
      throw new Error(
        "Use: tracedojo mcp [--config dojo/workflow.json] [--adapter dojo/adapter.mjs] [--out-dir .tracedojo/mcp]",
      );
    // stdout carries the MCP protocol only; nothing else may print here.
    const stop = new AbortController();
    const shutdown = () => stop.abort();
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    await serveMcp(
      {
        cwd: process.cwd(),
        config: values.config ?? "dojo/workflow.json",
        adapter: values.adapter ?? "dojo/adapter.mjs",
        outDir: values["out-dir"] ?? ".tracedojo/mcp",
        cliPath: fileURLToPath(import.meta.url),
      },
      process.stdin,
      process.stdout,
      stop.signal,
    );
    // stdin may still hold the event loop open after a signal.
    process.exit(process.exitCode ?? 0);
  }
  if (command === "proxy" && positionals[1] === "connect") {
    if (
      positionals.length !== 3 ||
      Object.keys(values).some((key) => key !== "port")
    )
      throw new Error("Use: tracedojo proxy connect <server> [--port 7357]");
    const port = Number(
      values.port ?? process.env.TRACEDOJO_PROXY_PORT ?? DEFAULT_PROXY_PORT,
    );
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error("--port must be from 1 to 65535.");
    process.exitCode = await connectStdio(positionals[2]!, port);
    return;
  }
  if (command === "upload") {
    if (
      positionals.length !== 2 ||
      Object.keys(values).some((key) => !["url", "project"].includes(key))
    )
      throw new Error("upload takes one report file and --url/--project.");
    const report = await readJson(resolve(positionals[1]!));
    const destination = {
      url: values.url ?? process.env.TRACEDOJO_URL ?? "",
      project: values.project ?? process.env.TRACEDOJO_PROJECT_ID ?? "",
      token: process.env.TRACEDOJO_UPLOAD_TOKEN ?? "",
    };
    const check = checkResult(report);
    if (check) {
      console.log(await uploadCheckResult(check, destination));
      return;
    }
    const receipt = await uploadWorkflowReports(report, destination);
    console.log(uploadMessage(receipt));
    return;
  }
  if (command === "replay") {
    await replay(positionals, values);
    return;
  }
  if (command === "compare") {
    if (
      positionals.length !== 1 ||
      !values.base ||
      !values.candidate ||
      Object.keys(values).some(
        (key) =>
          ![
            "base",
            "candidate",
            "out",
            "summary",
            "base-sha",
            "head-sha",
          ].includes(key),
      )
    )
      throw new Error("compare requires --base and --candidate report files.");
    if (
      (values["base-sha"] || values["head-sha"]) &&
      (!/^[a-f0-9]{40}$/.test(values["base-sha"] ?? "") ||
        !/^[a-f0-9]{40}$/.test(values["head-sha"] ?? ""))
    )
      throw new Error(
        "Provide both --base-sha and --head-sha as full commit hashes.",
      );
    const readOptional = async (file: string) => {
      try {
        return await readJson(resolve(file));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return undefined;
        throw error;
      }
    };
    const result = compareWorkflowBatches(
      await readOptional(values.base),
      await readOptional(values.candidate),
    );
    const destination = resolve(
      values.out ?? `.tracedojo/comparisons/${randomUUID()}.json`,
    );
    await mkdir(dirname(destination), { recursive: true });
    const output = await open(destination, "wx", 0o600);
    let summary: Awaited<ReturnType<typeof open>> | undefined;
    let saved = false;
    try {
      if (values.summary) {
        await mkdir(dirname(resolve(values.summary)), { recursive: true });
        summary = await open(resolve(values.summary), "wx", 0o600);
      }
      const source = values["base-sha"]
        ? { baseSha: values["base-sha"], headSha: values["head-sha"] }
        : undefined;
      await output.writeFile(
        JSON.stringify({ ...result, ...(source ? { source } : {}) }, null, 2) +
          "\n",
      );
      if (summary) await summary.writeFile(comparisonSummary(result));
      saved = true;
      console.log(result.reason);
      process.exitCode = comparisonExitCode(result);
    } finally {
      await output.close();
      await summary?.close();
      if (!saved) {
        await unlink(destination);
        if (summary) await unlink(resolve(values.summary!));
      }
    }
    return;
  }
  if (command === "explain") {
    if (Object.keys(values).length || positionals.length !== 2)
      throw new Error("Usage: tracedojo explain report.json");
    const report = JSON.parse(await readFile(resolve(positionals[1]!), "utf8"));
    console.log(explainFailures(report));
    return;
  }
  const allowed =
    command === "test"
      ? ["config", "adapter", "out", "trials", "summary", "commit", "scenarios"]
      : command === "proxy"
        ? ["config", "out", "trials", "summary", "commit", "port"]
        : command === "init"
          ? ["out", "ci", "template", "virtual-time", "fault-pack"]
          : command === "templates"
            ? []
            : command === "import"
              ? ["out", "draft-only", "format"]
              : ["out"];
  if (
    Object.keys(values).some((key) => !allowed.includes(key)) ||
    positionals.length !== (command === "import" ? 2 : 1)
  )
    throw new Error("Unsupported arguments. See --help.");
  if (command === "templates") {
    const width = Math.max(...templateWorlds.map((world) => world.id.length));
    for (const world of templateWorlds)
      console.log(
        `${world.id.padEnd(width)}  ${world.title}${faultPackIds.includes(world.id) ? "  [fault pack]" : ""}`,
      );
    console.log(
      "\nJoin two simulations with + to test an agent that uses both, like --template stripe+slack.\nAdd --fault-pack to init a template marked [fault pack] to include its service-specific failures.",
    );
    return;
  }
  if (command === "init") {
    const directory = resolve(values.out ?? "dojo");
    await createStarter(
      directory,
      values.ci ?? false,
      values.template,
      values["virtual-time"] ?? false,
      values["fault-pack"] ?? false,
    );
    console.log(
      `Created ${directory}. See its README.md to run the example and connect your agent.${modelStarterNeeds(values.template) === "openai" ? `\nIts agent uses the official openai npm client.${packageResolves("openai", directory) ? "" : " Install it with: npm install openai"}\nNo key needed: tracedojo test runs it against a scripted stand-in model.` : ""}${values.ci ? "\nCreated test/comment workflows and .github/tracedojo/comment.cjs. Commit these files, your SDK dependency, and lockfile to the default branch before running PR checks." : ""}`,
    );
    return;
  }
  if (command === "demo") {
    const directory = resolve(values.out ?? `.tracedojo/demo-${randomUUID()}`);
    await mkdir(dirname(directory), { recursive: true });
    const { before, after } = await runDemo(directory);
    console.log(
      "A booking succeeded. Its confirmation timed out. The agent retried.",
    );
    console.log(
      `Before: ${before.runs[0]!.status}. ${before.runs[0]!.metrics.mutations} bookings saved, so the customer was booked twice.`,
    );
    console.log(
      `After:  ${after.runs[0]!.status}. ${after.runs[0]!.metrics.mutations} booking saved. The retry found the first booking and reused it.`,
    );
    console.log(
      "Both versions pass when nothing goes wrong. Scripted example; no model calls.",
    );
    // `npx tracedojo@X` runs this SDK's own bin, not the wrapper, so pin to this
    // version. The wrapper and the SDK always share it (the journey gate checks).
    const npx = `npx tracedojo@${sdkVersion}`;
    const shown = (name: string) =>
      relative(process.cwd(), join(directory, name)) || join(directory, name);
    console.log(
      `See what the agent saw and what changed (no account needed):\n  ${npx} explain ${shown("before.json")}\n  ${npx} explain ${shown("after.json")}\nTo browse the reports in a dashboard, see https://tracedojo.com/docs#inspect-and-save-reports`,
    );
    return;
  }
  if (!["test", "proxy", "import"].includes(command))
    throw new Error("Unknown command. See --help.");
  const format = traceFormat(values.format);
  if (!values.out && command === "import")
    throw new Error(
      "Choose a new --out directory (or file with --draft-only). Existing files are never overwritten.",
    );
  if (command === "import" && !values["draft-only"]) {
    const result = await createTraceStarter(
      importTrace(await readTrace(resolve(positionals[1]!)), format),
      resolve(values.out!),
    );
    console.log(
      `Created a starter test that plays back ${result.calls} recorded calls to ${result.tools} placeholder tools. See README.md for the test command and TODOs. It does not test your real agent yet.`,
    );
    return;
  }
  let workflow: Workflow | undefined;
  let proxyConfig: ReturnType<typeof parseProxyConfig> | undefined;
  const trials = Number(values.trials ?? 1);
  if (command === "proxy") {
    if (values.commit !== undefined) commitShaSchema.parse(values.commit);
    values.config ??= "dojo/proxy.json";
    proxyConfig = parseProxyConfig(await readJson(resolve(values.config)));
    if (!Number.isInteger(trials) || trials < 1 || trials > 20)
      throw new Error("--trials must be from 1 to 20.");
    if (values.port !== undefined && !/^\d{1,5}$/.test(values.port))
      throw new Error("--port must be a number.");
  }
  if (command === "test") {
    if (values.commit !== undefined) commitShaSchema.parse(values.commit);
    values.config ??= "dojo/workflow.json";
    values.adapter ??= "dojo/adapter.mjs";
    workflow = parseWorkflow(await readJson(resolve(values.config)));
    if (values.scenarios !== undefined) {
      const wanted = values.scenarios.split(",").map((id) => id.trim());
      const ids = new Set(workflow.scenarios.map((s) => s.id));
      const unknown = wanted.find((id) => !ids.has(id));
      if (unknown !== undefined)
        throw new Error(`Unknown scenario: ${unknown}.`);
      workflow = {
        ...workflow,
        scenarios: workflow.scenarios.filter((s) => wanted.includes(s.id)),
      };
    }
    if (!Number.isInteger(trials) || trials < 1 || trials > 20)
      throw new Error("--trials must be from 1 to 20.");
    if (
      !/\.(?:mjs|js)$/.test(values.adapter) ||
      !(await stat(resolve(values.adapter))).isFile()
    )
      throw new Error("--adapter must be a local .mjs or .js file.");
  }
  const destination = resolve(
    values.out ?? `.tracedojo/reports/${randomUUID()}.json`,
  );
  await mkdir(dirname(destination), { recursive: true });
  const output = await open(destination, "wx", 0o600);
  let saved = false;
  let summaryOutput: Awaited<ReturnType<typeof open>> | undefined;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    // Reserve every destination before invoking customer code or a paid model.
    if (values.summary) {
      await mkdir(dirname(resolve(values.summary)), { recursive: true });
      summaryOutput = await open(resolve(values.summary), "wx", 0o600);
    }
    if (command === "import") {
      const draft = importTrace(
        await readTrace(resolve(positionals[1]!)),
        format,
      );
      await output.writeFile(JSON.stringify(draft, null, 2) + "\n");
      saved = true;
      console.log(
        `Saved a draft to review with ${draft.observedCalls.length} recorded tool calls. Add starting data, tools, and checks before running it.`,
      );
      return;
    }
    if (command === "proxy") {
      const batch = sanitizeWorkflowBatch(
        await runProxy(proxyConfig, {
          configDir: dirname(resolve(values.config!)),
          trials,
          signal: controller.signal,
          commitSha: values.commit,
          ...(values.port !== undefined ? { port: Number(values.port) } : {}),
          onListening: (port) =>
            console.log(`Proxy listening on http://127.0.0.1:${port}`),
        }),
      );
      await output.writeFile(JSON.stringify(batch, null, 2) + "\n");
      saved = true;
      if (summaryOutput) await summaryOutput.writeFile(workflowSummary(batch));
      printBatch(batch, destination, detailChecks(proxyConfig!.checks));
      process.exitCode = workflowExitCode(batch);
      return;
    }
    // The environment points at the stand-in before the adapter loads, because
    // model clients often read their base URL when they are constructed.
    const batch = sanitizeWorkflowBatch(
      await withScriptedModel(workflow!, dirname(resolve(values.config!)), async (model) => {
        let adapter: WorkflowAdapter;
        try {
          adapter = await import(pathToFileURL(resolve(values.adapter!)).href);
        } catch (error) {
          // Name a missing npm package, and only that: other load errors can
          // quote adapter source or inputs.
          const missing =
            (error as { code?: unknown }).code === "ERR_MODULE_NOT_FOUND"
              ? /^Cannot find package '((?:@[\w.-]+\/)?[\w.-]+)'/.exec(
                  String((error as Error).message),
                )?.[1]
              : undefined;
          throw new Error(
            missing
              ? `Could not load the adapter: it imports ${missing}, which is not installed. Install it: npm install ${missing}`
              : "Could not load the adapter. Check its syntax and installed dependencies.",
          );
        }
        return runWorkflow(workflow!, adapter, {
          trials,
          signal: controller.signal,
          commitSha: values.commit,
          ...(model ? { model } : {}),
        });
      }),
    );
    await output.writeFile(JSON.stringify(batch, null, 2) + "\n");
    saved = true;
    if (summaryOutput) await summaryOutput.writeFile(workflowSummary(batch));
    printBatch(batch, destination, detailChecks(workflow!.checks));
    process.exitCode = workflowExitCode(batch);
  } finally {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
    await output.close();
    await summaryOutput?.close();
    if (!saved) await unlink(destination);
    if (!saved && summaryOutput) await unlink(resolve(values.summary!));
  }
}

main().catch((error: unknown) => {
  // Schema validation errors can contain customer inputs; print only where
  // the input is wrong and the rule it broke, never the values.
  const exists = (error as { code?: string; path?: string } | null)?.code;
  const generic =
    "Invalid input or output. Check the file paths, the JSON, and the workflow file's fields.";
  const safe =
    exists === "EEXIST"
      ? existingOutput((error as { path?: string }).path)
      : error instanceof ZodError
        ? [generic, ...describeIssues(error).map((line) => `  ${line}`)].join("\n")
        : error instanceof Error && error.constructor === Error
          ? error.message
          : generic;
  console.error(safe);
  process.exitCode = 2;
});

/** Reports are evidence, so an existing --out file is kept and the run stops before it starts. */
function existingOutput(path: string | undefined) {
  const name = path ? relative(process.cwd(), path) || path : "The output file";
  return `${name} already exists, and TraceDojo never overwrites a saved report. Pass a new --out path, or delete the old file and run again.`;
}

/** Ids of checks whose failure prints its detail sentence, not expected and observed JSON. */
function detailChecks(checks: readonly { id: string; type: string }[]): Set<string> {
  return new Set(
    checks
      .filter((check) => check.type === "matches_control" || check.type === "extra_calls")
      .map((check) => check.id),
  );
}

/** Prints each trial with the checks that failed, starting with the control. */
function printBatch(
  batch: WorkflowBatch,
  destination: string,
  detailIds: Set<string> = new Set(),
) {
  const failureLine = (check: WorkflowReport["assertions"][number]) =>
    lineFor(check, { preferDetail: detailIds.has(check.id) });
  if (usedScriptedModel(batch)) console.log(SCRIPTED_MODEL_LABEL);
  for (const [i, run] of (batch.failedControls ?? []).entries()) {
    console.log(`Control attempt ${i + 1}: ${run.status}`);
    printIssue(run);
    for (const check of run.assertions.filter((c) => !c.passed))
      console.log(`  ${failureLine(check)}`);
  }
  console.log(
    batch.failedControls
      ? `Control attempt ${batch.failedControls.length + 1}: ${batch.baseline.status}`
      : `Control: ${batch.baseline.status}`,
  );
  printIssue(batch.baseline);
  for (const check of batch.baseline.assertions.filter((c) => !c.passed))
    console.log(`  ${failureLine(check)}`);
  for (const run of batch.runs) {
    console.log(`${run.scenario.title}: ${run.status}`);
    const untested = unreachedLine(run);
    if (untested) console.log(`  ${untested}`);
    printIssue(run);
    for (const check of run.assertions.filter((c) => !c.passed))
      console.log(`  ${failureLine(check)}`);
  }
  if (batch.skippedReason) console.log(batch.skippedReason);
  console.log(
    `Completed ${batch.runs.length}/${batch.planned} fault trials. Report: ${destination}`,
  );
}

/** Why a run stopped early or tested nothing, as its last error or limit event says. */
function printIssue(run: WorkflowReport) {
  if (!run.issue) return;
  const event = [...run.events]
    .reverse()
    .find((e) => e.kind === 'error' || e.kind === 'limit');
  console.log(`  ${event?.detail ?? `Run stopped: ${run.issue}.`}`);
}

/** Why an inconclusive trial tested nothing: the fault's tool was never called. */
function unreachedLine(run: WorkflowReport): string | undefined {
  if (run.status !== "inconclusive" || run.issue || run.fault.triggered)
    return undefined;
  const fault = run.scenario.fault;
  if (!("tool" in fault))
    return "The fault never fired, so this scenario was not tested.";
  const reached =
    fault.occurrence > 1
      ? `never made call ${fault.occurrence} to ${fault.tool}`
      : `never called ${fault.tool}`;
  return `The agent ${reached}, so this fault was not tested. Remove the scenario or point it at a call your agent makes.`;
}

/**
 * Imports a trace, writes its playback scaffold, and runs it in one step.
 * The report is ordinary test evidence; the scaffold is temporary unless --dojo.
 */
async function replay(
  positionals: string[],
  values: Record<string, string | boolean | undefined>,
) {
  const allowed = ["format", "dojo", "out", "summary", "commit"];
  if (
    positionals.length !== 2 ||
    Object.keys(values).some((key) => !allowed.includes(key))
  )
    throw new Error("replay takes one trace file. See --help.");
  const option = (key: string) =>
    typeof values[key] === "string" ? (values[key] as string) : undefined;
  const commit = option("commit");
  if (commit !== undefined) commitShaSchema.parse(commit);
  const draft = importTrace(
    await readTrace(resolve(positionals[1]!)),
    traceFormat(option("format")),
  );
  const kept = option("dojo");
  const scratch = kept
    ? undefined
    : await mkdtemp(join(tmpdir(), "tracedojo-replay-"));
  const directory = kept ? resolve(kept) : join(scratch!, "dojo");
  const destination = resolve(
    option("out") ?? `.tracedojo/reports/${randomUUID()}.json`,
  );
  const summaryPath = option("summary");
  let output: Awaited<ReturnType<typeof open>> | undefined;
  let summaryOutput: Awaited<ReturnType<typeof open>> | undefined;
  let saved = false;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    // Reserve the report paths before writing the scaffold or running anything.
    await mkdir(dirname(destination), { recursive: true });
    output = await open(destination, "wx", 0o600);
    if (summaryPath) {
      await mkdir(dirname(resolve(summaryPath)), { recursive: true });
      summaryOutput = await open(resolve(summaryPath), "wx", 0o600);
    }
    const scaffold = await createTraceStarter(draft, directory, {
      replay: true,
    });
    console.log(
      `Replaying ${plural(scaffold.calls, "recorded call")} to ${plural(scaffold.tools, "tool")} from the ${{ langsmith: "LangSmith", otel: "OpenTelemetry", json: "JSON" }[draft.source.provider]} trace. Scripted playback; no model or service is called.`,
    );
    const workflow = parseWorkflow(
      await readJson(join(directory, "workflow.json")),
    );
    const adapter: WorkflowAdapter = await import(
      pathToFileURL(join(directory, "adapter.mjs")).href
    );
    const batch = sanitizeWorkflowBatch(
      await runWorkflow(workflow, adapter, {
        signal: controller.signal,
        commitSha: commit,
      }),
    );
    await output.writeFile(JSON.stringify(batch, null, 2) + "\n");
    saved = true;
    if (summaryOutput) await summaryOutput.writeFile(workflowSummary(batch));
    printBatch(batch, destination, detailChecks(workflow.checks));
    if (batch.baseline.status !== "passed")
      console.log(
        "Playback stops at a recorded error, a missing output, or calls with the same inputs and different results. Rerun with --dojo DIR and implement those tools in its adapter.mjs.",
      );
    if (kept)
      console.log(
        `Starter test kept in ${directory}. Its README.md lists the TODOs that turn it into a test of your agent.`,
      );
    process.exitCode = workflowExitCode(batch);
  } finally {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
    await output?.close();
    await summaryOutput?.close();
    if (output && !saved) await unlink(destination);
    if (summaryOutput && !saved) await unlink(resolve(summaryPath!));
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
