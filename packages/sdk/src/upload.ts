// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { z } from 'zod';
import { parseWorkflowReports } from './reports.js';

export interface UploadOptions {
  url: string;
  project: string;
  token: string;
}

/** Checks where an upload goes before any of it is sent. */
export function uploadEndpoint(options: UploadOptions): URL {
  const origin = new URL(options.url);
  if (
    !z.uuid().safeParse(options.project).success ||
    !/^td_upload_[a-f0-9]{64}$/.test(options.token)
  )
    throw new Error('Supply a valid project ID and TRACEDOJO_UPLOAD_TOKEN.');
  if (
    (origin.protocol !== 'https:' &&
      !(
        origin.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
      )) ||
    origin.pathname !== '/' ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash
  )
    throw new Error(
      'Use an HTTPS origin, or HTTP on localhost for development.',
    );
  return new URL(`/api/projects/${options.project}/runs`, origin);
}

/** Sends one upload, trying again when the network or the server briefly fails. */
export async function postUpload(
  endpoint: URL,
  token: string,
  body: string,
  send: typeof fetch,
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await send(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body,
        signal: AbortSignal.timeout(30000),
      });
    } catch {
      if (attempt < 2) continue;
      throw new Error(
        'Upload could not connect. The local report is preserved; retry safely.',
      );
    }
    if (![408, 500, 502, 503, 504].includes(response.status) || attempt === 2)
      return response;
    await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
  }
}

export async function uploadWorkflowReports(
  input: unknown,
  options: UploadOptions,
  send: typeof fetch = fetch,
) {
  const endpoint = uploadEndpoint(options);
  const reports = parseWorkflowReports(input);
  let inserted = 0;
  let duplicates = 0;
  for (let start = 0; start < reports.length; start += 21) {
    const chunk = reports.slice(start, start + 21);
    const scripted = chunk.some((report) => report.execution?.model !== undefined);
    const body = JSON.stringify({
      schemaVersion: 'workflow-upload/1',
      reports: chunk,
    });
    if (Buffer.byteLength(body) > 5_000_000)
      throw new Error(
        'This upload exceeds 5 MB. Upload smaller report groups.',
      );
    const response = await postUpload(endpoint, options.token, body, send);
    if (response.status === 400 && scripted)
      throw new Error(
        'Upload rejected (HTTP 400). This server does not support scripted-model reports yet. Upgrade TraceDojo on the server, or upload reports from a live model. The local report is preserved; retry safely.',
      );
    if (response.status !== 201)
      throw new Error(
        `Upload rejected (HTTP ${response.status}). Check your project, token, or quota. The local report is preserved; retry safely.`,
      );
    const receipt = z
      .object({
        inserted: z.number().int().nonnegative(),
        duplicates: z.number().int().nonnegative(),
        runIds: z.array(z.string()),
      })
      .safeParse(await response.json().catch(() => null));
    if (
      !receipt.success ||
      receipt.data.inserted + receipt.data.duplicates !== chunk.length ||
      receipt.data.runIds.length !== chunk.length ||
      receipt.data.runIds.some((id, i) => id !== chunk[i]!.id)
    )
      throw new Error(
        'Unexpected upload receipt. The local report is preserved; retry safely.',
      );
    inserted += receipt.data.inserted;
    duplicates += receipt.data.duplicates;
  }
  return {
    count: reports.length,
    inserted,
    duplicates,
    url: new URL(`/projects/${options.project}/workflows`, options.url).href,
  };
}

/** Report what the server stored, not how many reports the file held. */
export function uploadMessage(receipt: {
  inserted: number;
  duplicates: number;
  url: string;
}, noun = 'report') {
  const stored = `${receipt.inserted} new ${receipt.inserted === 1 ? noun : `${noun}s`}`;
  const counts = receipt.duplicates
    ? `${stored}, ${receipt.duplicates} already stored`
    : stored;
  return `Uploaded ${counts}. ${receipt.url}`;
}
