// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { z } from 'zod';
import { sanitizeJson } from './privacy.js';
import { postUpload, uploadEndpoint, uploadMessage, type UploadOptions } from './upload.js';

const verdict = z.enum(['pass', 'fail', 'inconclusive']);
const shared = {
  id: z.string(),
  run: z.object({ id: z.uuid(), createdAt: z.iso.datetime() }).optional(),
};
// Only these fields are read, so database rows and tool input stay on this machine.
const savedReport = z.discriminatedUnion('schemaVersion', [
  z.object({
    ...shared,
    schemaVersion: z.literal('webhook-report/1'),
    cases: z.array(z.object({ flow: z.string(), case: z.string(), verdict, reason: z.string() })),
  }),
  z.object({
    ...shared,
    schemaVersion: z.literal('server-report/1'),
    cases: z.array(
      z.object({ check: z.enum(['scan', 'retry']), tool: z.string(), case: z.string(), verdict, reason: z.string() }),
    ),
  }),
]);

/** What TraceDojo saves about one webhook or server check. */
export interface CheckResult {
  schemaVersion: 'check-result/1';
  runId: string;
  createdAt: string;
  kind: 'webhook' | 'server-retry' | 'server-scan';
  name: string;
  cases: { target: string; case: string; verdict: z.infer<typeof verdict>; reason: string }[];
}

/** The uploadable part of a webhook or server report, or undefined for any other file. */
export function checkResult(input: unknown): CheckResult | undefined {
  const version = (input as { schemaVersion?: unknown } | null)?.schemaVersion;
  if (version !== 'webhook-report/1' && version !== 'server-report/1') return undefined;
  const report = savedReport.parse(input);
  if (!report.cases.length) throw new Error('This report has no results to upload.');
  if (!report.run)
    throw new Error('This report was saved by an older TraceDojo. Run the check again with --out, then upload that file.');
  const kind =
    report.schemaVersion === 'webhook-report/1' ? 'webhook' : (`server-${report.cases[0]!.check}` as const);
  return sanitizeJson({
    schemaVersion: 'check-result/1',
    runId: report.run.id,
    createdAt: report.run.createdAt,
    kind,
    name: report.id,
    cases: report.cases.map((item) => ({
      target: 'flow' in item ? item.flow : item.tool,
      case: item.case,
      verdict: item.verdict,
      reason: item.reason.slice(0, 2000),
    })),
  }) as unknown as CheckResult;
}

/** Upload one result and return the line to print. */
export async function uploadCheckResult(
  result: CheckResult,
  options: UploadOptions,
  send: typeof fetch = fetch,
): Promise<string> {
  const response = await postUpload(uploadEndpoint(options), options.token, JSON.stringify(result), send);
  const kept = 'Your local report is unchanged.';
  if (response.status === 402)
    throw new Error(
      `Upload rejected (HTTP 402). Saving check results needs a Solo or Team plan with runs left this month: ${new URL('/pricing', options.url).href}. ${kept}`,
    );
  if (response.status !== 201)
    throw new Error(`Upload rejected (HTTP ${response.status}). Check your project and upload token. ${kept}`);
  const receipt = z
    .object({ inserted: z.number().int().nonnegative(), duplicates: z.number().int().nonnegative() })
    .safeParse(await response.json().catch(() => null));
  if (!receipt.success || receipt.data.inserted + receipt.data.duplicates !== 1)
    throw new Error(`Unexpected upload receipt. ${kept} Retry safely.`);
  return uploadMessage(
    { ...receipt.data, url: new URL(`/projects/${options.project}/checks`, options.url).href },
    'result',
  );
}
