// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { basename } from 'node:path';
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
