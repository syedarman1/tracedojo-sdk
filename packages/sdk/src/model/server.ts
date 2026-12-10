// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { basename, resolve } from 'node:path';
import { z } from 'zod';
import { errorResponse, protocolForPath, readRequest, writeResponse } from './protocols.js';
import { decideTurn, parseModelScript, scriptSha256, type ModelScript } from './script.js';

export interface ScriptedModel {
  /** Origin with no trailing slash. OpenAI clients use `${url}/v1`, Anthropic clients use `url`. */
  url: string;
  sha256: string;
  /** Well-formed chat requests answered so far. */
  requests(): number;
  close(): Promise<void>;
}

const MAX_BODY = 8 * 1024 * 1024;

export const MODEL_UNUSED =
  'The agent never called the scripted model. Point its model client at OPENAI_BASE_URL or ANTHROPIC_BASE_URL.';
export const SCRIPTED_MODEL_LABEL =
  "Model: scripted stand-in. This tests your agent's code, not a real model's judgment.";
const PLACEHOLDER_KEY = 'tracedojo-scripted-model';

/** True when any report in the batch ran against the scripted stand-in. */
export function usedScriptedModel(batch: {
  baseline: { execution?: { model?: unknown } };
  runs: { execution?: { model?: unknown } }[];
  failedControls?: { execution?: { model?: unknown } }[];
}): boolean {
  return [batch.baseline, ...batch.runs, ...(batch.failedControls ?? [])].some(
    (report) => report.execution?.model !== undefined,
  );
}

/**
 * Point model SDKs at the stand-in: base URLs always (a URL already set in the
 * shell would otherwise bill a real model under a scripted label), placeholder
 * keys only where unset. Returns a function that restores the previous values.
 */
export function applyModelEnv(model: { url: string }): () => void {
  const values: Record<string, string | undefined> = {
    OPENAI_BASE_URL: `${model.url}/v1`,
    // LangChain's ChatOpenAI reads OPENAI_API_BASE before OPENAI_BASE_URL.
    OPENAI_API_BASE: `${model.url}/v1`,
    ANTHROPIC_BASE_URL: model.url,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? PLACEHOLDER_KEY,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? PLACEHOLDER_KEY,
  };
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  return () => {
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  };
}

/**
 * Run `body` with the workflow's scripted model started and the environment
 * pointed at it, or with no model when the workflow does not ask for one.
 */
export async function withScriptedModel<T>(
  workflow: { model?: { script: string } },
  baseDir: string,
  body: (model?: ScriptedModel) => Promise<T>,
): Promise<T> {
  if (!workflow.model) return body();
  const model = await startScriptedModel(
    await loadModelScript(resolve(baseDir, workflow.model.script)),
  );
  const restore = applyModelEnv(model);
  try {
    return await body(model);
  } finally {
    restore();
    await model.close();
  }
}

/** Read and validate a model-script/1 file. Errors name the file. */
export async function loadModelScript(path: string): Promise<ModelScript> {
  const file = basename(path);
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    throw new Error(`Could not read the model script ${path}.`);
  }
  try {
    return parseModelScript(JSON.parse(raw));
  } catch (error) {
    if (error instanceof z.ZodError)
      throw new Error(
        `${file} is not a valid model script: ${error.issues
          .map((issue) => `${issue.path.join('.') || 'script'}: ${issue.message}`)
          .join('; ')}`,
      );
    throw new Error(
      `${file} is not a valid model script: ${error instanceof SyntaxError ? 'invalid JSON' : (error as Error).message}`,
    );
  }
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('too large'));
        request.destroy();
      } else chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

/** Serve a scripted stand-in model for the OpenAI and Anthropic chat APIs on 127.0.0.1. */
export async function startScriptedModel(
  script: ModelScript,
  options: { port?: number; host?: string } = {},
): Promise<ScriptedModel> {
  let answered = 0;
  const server = createServer((request, response) => {
    void (async () => {
      const protocol = protocolForPath(request.method ?? 'GET', request.url ?? '/');
      const send = (out: { status: number; headers: Record<string, string>; body: string }) =>
        response.writeHead(out.status, out.headers).end(out.body);
      if (!protocol)
        return send(
          errorResponse(undefined, 404, 'The scripted model serves chat completions, responses and messages only.'),
        );
      let body: unknown;
      try {
        body = JSON.parse(await readBody(request));
      } catch {
        return send(errorResponse(protocol, 400, 'The request body is not valid JSON.'));
      }
      const read = readRequest(protocol, body);
      const turn = decideTurn(script, read.offeredTools, read.history);
      answered++;
      send(
        writeResponse(protocol, turn, {
          model: read.model,
          stream: read.stream,
          id: `tracedojo_${answered}`,
        }),
      );
    })().catch(() => {
      if (!response.headersSent) response.writeHead(500).end();
    });
  });
  const host = options.host ?? '127.0.0.1';
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The scripted model did not start.');
  return {
    url: `http://${host}:${address.port}`,
    sha256: scriptSha256(script),
    requests: () => answered,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
