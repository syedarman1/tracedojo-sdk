// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { z } from 'zod';
import { describeIssues } from '../issues.js';
import { boundedJson } from '../schema.js';
import { proxyServerSchema } from '../proxy/config.js';
import { JSON_POINTER } from '../pointer.js';

export const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/);
/** MCP tool names allow dots and slashes, unlike report names. */
const toolName = z.string().regex(/^[A-Za-z0-9_./-]{1,128}$/);
const command = z.array(z.string().min(1).max(4000)).min(1).max(100);
const env = z
  .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(10000))
  .optional();
const cwd = z.string().min(1).max(4000).optional();
const pointer = z
  .string()
  .max(500)
  .regex(JSON_POINTER, 'Use a JSON pointer such as /charges/0/id.');
export const pointers = z.array(pointer).min(1).max(100);

/** A real state to restore and read: a SQLite file, or commands. */
export const stateSchema = z
  .strictObject({
    sqlite: z.string().min(1).max(4000).optional(),
    reset: command.optional(),
    probe: command.optional(),
    cwd,
    env,
  })
  .refine((state) => !!state.sqlite !== !!state.probe && !(state.sqlite && state.reset), {
    message: 'Give either sqlite, the path of a SQLite file, or probe and reset commands.',
  });

/** A server check: scan a server's tools with bad input, or check that retried writes apply once. */
export const serverConfigSchema = z.strictObject({
  schemaVersion: z.literal('server/1'),
  id: name,
  /** The MCP server under test: a command to start over stdio, or a URL. */
  server: proxyServerSchema,
  /** Tool kinds. Undeclared tools use the MCP readOnlyHint, else write. */
  tools: z.record(toolName, z.enum(['read', 'write'])).optional(),
  /**
   * The server's real state: a SQLite file TraceDojo restores and reads itself,
   * or commands that restore and print it.
   */
  state: stateSchema.optional(),
  /** Send invalid input to write tools too. Only for a sandbox you declare. */
  allowWrites: z.boolean().default(false),
  /** How long each request may take before it counts as a hang. */
  timeoutMs: z.number().int().min(1).max(600_000).default(10_000),
  /**
   * A valid input for a tool, when the one the scan builds from the schema is
   * refused: a real path, URL or ID. Every bad-input case breaks one rule of it.
   */
  scan: z
    .strictObject({
      tools: z.record(toolName, z.strictObject({ arguments: z.record(z.string(), z.json()) })),
    })
    .optional(),
  retry: z
    .strictObject({
      tools: z.record(
        toolName,
        z.strictObject({
          /** The exact arguments each retry run sends. */
          arguments: z.record(z.string(), z.json()),
          /** Paths left out of the default comparison (random IDs, timestamps). */
          ignore: pointers.optional(),
          /** Paths compared in full, on top of array lengths and numbers. */
          compare: pointers.optional(),
          /**
           * The server answers a duplicate with an error. A refused retry that
           * left exactly one write then passes instead of being inconclusive.
           */
          refusedIsDuplicate: z.boolean().optional(),
        }),
      ),
    })
    .optional(),
});
export type ServerConfig = z.infer<typeof serverConfigSchema>;

export function parseServerConfig(input: unknown): ServerConfig {
  boundedJson(input, 500000);
  return serverConfigSchema.parse(input);
}

/**
 * What went wrong reading a server config, for the terminal: the field and
 * the rule it broke ("unknown field 'bogus'"), never the values in it.
 */
export function serverConfigError(error: unknown): string | undefined {
  if (error instanceof z.ZodError) return `Invalid server config: ${describeIssues(error).join('; ')}.`;
  if (error instanceof SyntaxError) return 'The server config is not valid JSON.';
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'The server config file was not found.';
  return undefined;
}
