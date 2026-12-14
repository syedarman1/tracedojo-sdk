// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { createHash } from 'node:crypto';
import { open, readFile, stat, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import {
  generateFaultMatrix,
  parseMatrixOptions,
  type MatrixOptions,
} from './matrix.js';
import {
  expandRecord,
  parseProxyConfig,
  type ProxyConfig,
  type ProxyServer,
} from './proxy/config.js';
import { boundedJson, isModelFault } from './schema.js';
import { connectServer, type Era } from './server/client.js';

/** The proxy config allows at most this many scenarios. */
export const MAX_PROXY_SCENARIOS = 10;
const toolName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;

export type Kind = 'read' | 'write';
export interface DiscoveredTool {
  name: string;
  server: string;
  kind: Kind;
  /** declared: the config's `tools`; hint: readOnlyHint true or false; default: no hint, so write. */
  source: 'declared' | 'hint' | 'default';
}

/** readOnlyHint true means read. Anything else, including no annotation, is a write: the safe default. */
export function kindFromTool(tool: object): Kind {
  const annotations = (tool as { annotations?: { readOnlyHint?: unknown } }).annotations;
  return annotations?.readOnlyHint === true ? 'read' : 'write';
}

const hasHint = (tool: object) =>
  typeof (tool as { annotations?: { readOnlyHint?: unknown } }).annotations
    ?.readOnlyHint === 'boolean';

/**
 * Connect to every server in a proxy config and list its tools. Only
 * `tools/list` is sent: no tool is called. `${NAME}` in env and headers is
 * read from the environment, as the proxy does.
 */
export async function discoverProxyTools(
  input: unknown,
  configDir: string,
  { timeoutMs = 10_000 }: { timeoutMs?: number } = {},
) {
  const servers = (input as { servers?: Record<string, ProxyServer> }).servers;
  if (!servers || typeof servers !== 'object')
    throw new Error('The proxy config has no servers to discover.');
  const tools: DiscoveredTool[] = [];
  const eras: Record<string, Era> = {};
  const notes: string[] = [];
  for (const server of Object.keys(servers).sort()) {
    const spec = servers[server]!;
    const expanded: ProxyServer =
      'command' in spec
        ? { ...spec, env: expandRecord(spec.env) }
        : { ...spec, headers: expandRecord(spec.headers) };
    let listed;
    let client;
    try {
      client = await connectServer(expanded, { baseDir: configDir, timeoutMs });
      eras[server] = client.era!;
      listed = await client.listTools();
    } catch (error) {
      throw new Error(
        `Could not list the tools of server "${server}": ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    } finally {
      await client?.close({ graceMs: 0 });
    }
    for (const tool of listed) {
      if (!toolName.test(tool.name)) {
        notes.push(
          `Skipped ${JSON.stringify(tool.name.slice(0, 120))} on ${server}: fault scenarios need a tool name of letters, digits, _ and -.`,
        );
        continue;
      }
      tools.push({
        name: tool.name,
        server,
        kind: kindFromTool(tool),
        source: hasHint(tool) ? 'hint' : 'default',
      });
    }
  }
  return { tools, eras, notes };
}

type Scenario = ProxyConfig['scenarios'][number];
type ToolScenario = Scenario & { fault: { type: string; tool: string } };

/** Validate a proxy config that may have no scenarios yet; returns its scenarios. */
function validateSource(source: Record<string, unknown>): Scenario[] {
  const existing = (Array.isArray(source.scenarios) ? source.scenarios : []) as Scenario[];
  parseProxyConfig({
    ...source,
    scenarios: existing.length
      ? existing
      : [{ id: 'placeholder', title: 'Placeholder', fault: { type: 'rate_limited', target: 'model' } }],
  });
  return existing;
}

/**
 * Turn discovered tools into a proxy config: `tools` gets every tool's kind
 * (a kind the config already declares wins), and `scenarios` keeps the
 * hand-written ones, then adds generated faults until the proxy's limit of 10.
 * Generated cases take turns across tools, writes first, so each tool gets a
 * case before any tool gets a second. The rest are returned in `omitted`.
 */
export function planProxyMatrix(
  input: unknown,
  discovered: DiscoveredTool[],
  options: MatrixOptions = {},
) {
  boundedJson(input, 500000);
  const source = input as Record<string, unknown>;
  const selected = parseMatrixOptions(options);
  const existing = validateSource(source);
  const declared = (source.tools ?? {}) as Record<string, Kind>;
  const notes: string[] = [];
  const kinds = new Map<string, DiscoveredTool>();
  for (const tool of discovered) {
    const entry: DiscoveredTool = Object.hasOwn(declared, tool.name)
      ? { ...tool, kind: declared[tool.name]!, source: 'declared' }
      : tool;
    const seen = kinds.get(tool.name);
    if (seen) {
      notes.push(
        `${tool.name} is on both ${seen.server} and ${tool.server}; the proxy faults it on either.`,
      );
      if (seen.kind === 'write') continue;
    }
    kinds.set(tool.name, entry);
  }
  for (const name of Object.keys(declared))
    if (!kinds.has(name))
      notes.push(`${name} is declared in "tools" but no server lists it. It was kept and gets no generated cases.`);
  const tools = [...kinds.values()].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  if (!tools.length) throw new Error('The servers list no tools to generate cases for.');
  let inventory = tools.map(({ name, kind }) => ({ name, kind }));
  if (inventory.length > 50) {
    if (!selected.tools)
      throw new Error(
        `The servers list ${inventory.length} tools; a matrix covers up to 50. Pick some with --tools.`,
      );
    inventory = inventory.filter((tool) => selected.tools!.includes(tool.name));
  }
  // Reuse the workflow matrix, so faults, applicability and copied check
  // adjustments match `tracedojo matrix` exactly.
  const handWritten = existing.filter(
    (scenario) => scenario.fault.type !== 'none' && !isModelFault(scenario.fault),
  );
  const matrix = generateFaultMatrix(
    {
      schemaVersion: 'workflow/1',
      id: source.id,
      title: source.title,
      task: source.task,
      initialState: {},
      ...(source.checks !== undefined ? { checks: source.checks } : {}),
      ...(source.invariants !== undefined ? { invariants: source.invariants } : {}),
      ...(handWritten.length ? { scenarios: handWritten } : {}),
    },
    inventory,
    selected,
  );
  const covered = new Set(
    (handWritten as ToolScenario[]).map((s) => `${s.fault.tool}\n${s.fault.type}`),
  );
  const ids = new Set(existing.map((scenario) => scenario.id));
  const scenarioId = (tool: string, type: string) => {
    const plain = `${tool}-${type.replaceAll('_', '-')}`;
    if (plain.length <= 100 && !ids.has(plain)) return plain;
    const digest = createHash('sha256').update(`${tool}\n${type}`).digest('hex').slice(0, 12);
    return `${tool.slice(0, 100 - digest.length - type.length - 2)}-${digest}-${type.replaceAll('_', '-')}`;
  };
  // Writes first: a lost or doubled write is the costliest failure.
  const queues = [...matrix.suites]
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'write' ? -1 : 1))
    .map((suite) =>
      suite.workflow.scenarios
        .filter(({ fault }) => !covered.has(`${(fault as { tool: string }).tool}\n${fault.type}`))
        .map(({ id: _id, ...scenario }) => scenario),
    );
  const ordered: ToolScenario[] = [];
  for (let round = 0; queues.some((queue) => round < queue.length); round++)
    for (const queue of queues) {
      const scenario = queue[round];
      if (!scenario) continue;
      const fault = scenario.fault as { type: string; tool: string };
      const id = scenarioId(fault.tool, fault.type);
      ids.add(id);
      ordered.push({ id, ...scenario } as ToolScenario);
    }
  const room = Math.max(0, MAX_PROXY_SCENARIOS - existing.length);
  const added = ordered.slice(0, room);
  const omitted = ordered.slice(room);
  const config = {
    ...structuredClone(source),
    tools: Object.fromEntries(
      [...new Set([...tools.map((tool) => tool.name), ...Object.keys(declared)])]
        .sort()
        .map((name) => [name, kinds.get(name)?.kind ?? declared[name]!]),
    ),
    scenarios: [...structuredClone(existing), ...added],
  } as Record<string, unknown> & { tools: Record<string, Kind> };
  parseProxyConfig(config);
  return { config, tools, added, omitted, notes };
}

/** Why a tool got its kind: declared, the server's readOnlyHint, or no hint (write). */
const sourceLabel = (tool: DiscoveredTool) =>
  tool.source === 'declared'
    ? 'declared in "tools"'
    : tool.source === 'hint'
      ? `readOnlyHint: ${tool.kind === 'read'}`
      : 'no readOnlyHint';

/** `tracedojo matrix proxy.json --discover`: read tools from the live servers and write a new proxy config. */
export async function runMatrixDiscover(
  positionals: string[],
  values: Record<string, string | boolean | undefined>,
): Promise<void> {
  const allowed = ['discover', 'out', 'tools', 'faults'];
  if (
    positionals.length > 2 ||
    Object.keys(values).some((key) => !allowed.includes(key))
  )
    throw new Error(
      'Use: tracedojo matrix proxy.json --discover [--tools a,b] [--faults x,y] [--out proxy.matrix.json]',
    );
  const configPath = resolve(positionals[1] ?? 'dojo/proxy.json');
  if ((await stat(configPath)).size > 5_000_000)
    throw new Error('JSON exceeds the 5 MB limit.');
  const input: unknown = JSON.parse(await readFile(configPath, 'utf8'));
  const configDir = dirname(configPath);
  const destination = resolve(
    typeof values.out === 'string'
      ? values.out
      : join(configDir, `${basename(configPath, extname(configPath))}.matrix.json`),
  );
  // Relative commands and paths resolve against the config's folder.
  if (relative(configDir, dirname(destination)) !== '')
    throw new Error(
      'Write the generated config next to the source config (--out in the same folder), so its relative commands still resolve.',
    );
  const options: MatrixOptions = {
    ...(typeof values.tools === 'string'
      ? { tools: values.tools.split(',').map((tool) => tool.trim()) }
      : {}),
    ...(typeof values.faults === 'string'
      ? { faults: values.faults.split(',').map((fault) => fault.trim()) as MatrixOptions['faults'] }
      : {}),
  };
  parseMatrixOptions(options);
  // Validate before starting any server or reserving the output.
  boundedJson(input, 500000);
  validateSource(input as Record<string, unknown>);
  const found = await discoverProxyTools(input, configDir);
  const plan = planProxyMatrix(input, found.tools, options);
  const file = await open(destination, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(
      `${relative(process.cwd(), destination) || destination} already exists, and TraceDojo never overwrites an existing file. Pass a new --out path.`,
    );
  });
  let saved = false;
  try {
    await file.writeFile(JSON.stringify(plan.config, null, 2) + '\n');
    saved = true;
  } finally {
    await file.close();
    if (!saved) await unlink(destination);
  }
  const eras = Object.entries(found.eras)
    .map(([server, era]) => `${server} (${era === 'modern' ? 'server/discover' : 'initialize'})`)
    .join(', ');
  console.log(`Listed tools from ${eras}. Only tools/list was sent; no tool was called.`);
  const width = Math.max(...plan.tools.map((tool) => tool.name.length));
  for (const tool of plan.tools)
    console.log(`  ${tool.name.padEnd(width)}  ${tool.kind.padEnd(5)}  ${sourceLabel(tool)}`);
  for (const note of [...found.notes, ...plan.notes]) console.log(note);
  const kept = (plan.config.scenarios as unknown[]).length - plan.added.length;
  console.log(
    `Wrote ${plan.added.length} generated scenario${plan.added.length === 1 ? '' : 's'}${kept ? ` after your ${kept} hand-written` : ''} to ${destination}`,
  );
  if (plan.omitted.length) {
    console.log(
      `A proxy config holds ${MAX_PROXY_SCENARIOS} scenarios, so ${plan.omitted.length} generated case${plan.omitted.length === 1 ? ' was' : 's were'} left out:`,
    );
    for (const scenario of plan.omitted) console.log(`  ${scenario.title}`);
    const covered = new Set(plan.added.map((scenario) => scenario.fault.tool));
    const uncovered = [...new Set(plan.omitted.map((scenario) => scenario.fault.tool))].filter(
      (tool) => !covered.has(tool),
    );
    console.log(
      uncovered.length
        ? `${uncovered.join(', ')} got no case. To cover the rest, run again with --tools or --faults and a new --out.`
        : 'Each tool got a case before any tool got a second. To cover the rest, run again with --tools or --faults and a new --out.',
    );
  }
  console.log(
    'readOnlyHint is the server\'s own claim. If a tool marked read changes state, the proxy marks that run inconclusive (tool_contract). Declare a kind in "tools" to override a hint. Review the scenarios before running tracedojo proxy.',
  );
}
