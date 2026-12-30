// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { mkdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { importLangSmithTrace, inferToolSignatures } from './langsmith.js';
import { boundedJson, parseWorkflow } from './schema.js';
import type { TraceDraft } from './trace-draft.js';

export async function createLangSmithStarter(
  input: unknown,
  directory: string,
) {
  return createTraceStarter(importLangSmithTrace(input), directory);
}

/** Writes a runnable playback scaffold for a draft from any trace importer. */
export async function createTraceStarter(
  draft: TraceDraft,
  directory: string,
  options: { replay?: boolean } = {},
) {
  if (draft.observedCalls.length > 90)
    throw new Error(
      'A starter test can hold at most 90 tool calls. Use --draft-only for larger traces.',
    );
  for (const call of draft.observedCalls) boundedJson(call, 40000);
  const signatures = inferToolSignatures(draft);
  const names = new Map(signatures.map((tool) => [tool.name, tool.alias]));
  const fixture = {
    ...draft,
    signatures,
    observedCalls: draft.observedCalls.map((call) => ({
      ...call,
      alias: names.get(call.name)!,
    })),
  };
  const workflow = parseWorkflow({
    schemaVersion: 'workflow/1',
    id: 'imported-trace-playback',
    title: 'Imported trace playback — needs review',
    task:
      draft.taskCandidate.slice(0, 10000).trim() ||
      'Replay the observed calls. Review the task before connecting an agent.',
    initialState: {},
    checks: [
      {
        id: 'playback-completes',
        label: 'Scripted playback completes (not a correctness check)',
        type: 'equals',
        source: 'completion',
        path: '/status',
        expected: 'completed',
      },
    ],
    scenarios: [
      {
        id: 'interrupted-playback',
        title: 'Recorded call sequence interrupted by a timeout',
        fault: {
          type: 'timeout_before',
          tool: fixture.observedCalls[0]!.alias,
        },
        // Replay is a regression check: playback must stop and report the
        // interruption rather than claim completion. Import keeps the
        // original demonstration, where this scenario fails.
        ...(options.replay
          ? {
              skipChecks: ['playback-completes'],
              checks: [
                {
                  id: 'playback-reports-interruption',
                  label:
                    'Playback reports the interrupted call instead of completing',
                  type: 'equals' as const,
                  source: 'completion' as const,
                  path: '/status',
                  expected: 'blocked',
                },
              ],
            }
          : {}),
      },
    ],
    limits: { maxToolCalls: 100, maxRepeatedCalls: 100, timeoutMs: 5000 },
  });
  const files: Record<string, string> = {
    'workflow.json': JSON.stringify(workflow, null, 2) + '\n',
    'trace.json': JSON.stringify(fixture, null, 2) + '\n',
    'adapter.mjs': await readFile(
      new URL('../templates/langsmith-adapter.mjs', import.meta.url),
      'utf8',
    ),
    'README.md': `# Turn this trace into an agent test\n\nThis starter test plays back the tool calls recorded in your trace. Text that looks private is hidden. It does not recreate your agent or know whether its results were right. It calls no model or outside service.\n\nRun with the SDK installed, replacing PATH with this directory:\n\n\`\`\`sh\nnpx --no-install tracedojo test --config PATH/workflow.json --adapter PATH/adapter.mjs\n\`\`\`\n\n${options.replay ? 'This starter test was made by tracedojo replay. If every recorded call succeeded, the control (a run with no fault) passes, and the timeout passes because playback reports the interruption instead of claiming it finished (exit 0). This shows that the trace plays back; it does not test your agent until you finish the steps below.' : 'If every recorded call succeeded, the control (a run with no fault) passes and the timeout fails (exit 1). That failure shows an interrupted recording, not a bug in your agent.'} If the trace has missing outputs, recorded errors, or different results for the same arguments, the control cannot pass until you finish the TODOs.\n\n## Finish the adapter\n\n1. Review trace.json. Its signatures list the input and output fields seen in this trace, not the tool's full API; a field marked required was in every recorded call. Tools whose names TraceDojo cannot use get a safe alias. Private text is found by pattern and some can be missed, so check the files before sharing them.\n2. Write each tool in adapter.mjs. The placeholders only return the recorded responses. Set kind to write for tools that change data, and make them change the state argument the way the real tool would. Add made-up starting data as initialState in workflow.json.\n3. Replace the playback check with your own checks on the final data and on what the agent must never do. Do not copy a recorded output into a check without reviewing it.\n4. Replace createAgent with your real agent, send all tool calls through context.call, and give the agent a version. Calls play back one at a time, even if they ran in parallel.\n5. Choose faults that matter to your workflow and run again. For a complete example, start from a template (tracedojo templates).\n\nThe adapter runs with your permissions and can use your environment and network. Keep .tracedojo/ and private trace files out of Git.\n`,
  };
  for (const name of ['LICENSE', 'NOTICE'])
    files[name] = await readFile(
      new URL(`../${name}`, import.meta.url),
      'utf8',
    );
  await mkdir(dirname(directory), { recursive: true });
  await mkdir(directory, { mode: 0o700 });
  const created: string[] = [];
  try {
    for (const [name, contents] of Object.entries(files)) {
      const path = resolve(directory, name);
      await writeFile(path, contents, { flag: 'wx', mode: 0o600 });
      created.push(path);
    }
  } catch (error) {
    for (const path of created.reverse()) await unlink(path);
    await rmdir(directory);
    throw error;
  }
  return { calls: draft.observedCalls.length, tools: signatures.length };
}
