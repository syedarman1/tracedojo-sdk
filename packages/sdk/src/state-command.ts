// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { execFile } from 'node:child_process';

/**
 * Run a state reset or probe command without a shell and resolve with its
 * standard output. A failure names only the program (command[0]), never its
 * arguments, which can hold secrets, plus the exit code and the last line it
 * wrote to stderr.
 */
export function runStateCommand(
  command: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((done, fail) =>
    execFile(
      command[0]!,
      command.slice(1),
      { cwd, env, timeout: 60000, maxBuffer: 2_000_000 },
      (error, stdout, stderr) => {
        if (!error) return done(stdout);
        const program = command[0]!;
        const code = (error as NodeJS.ErrnoException).code;
        const why =
          code === 'ENOENT'
            ? 'was not found'
            : code === 'EACCES'
              ? 'is not executable'
              : error.killed
                ? 'was stopped after 60 seconds'
                : typeof code === 'number'
                  ? `exited with code ${code}`
                  : `failed (${code ?? error.signal ?? 'unknown error'})`;
        const last = String(stderr).trim().split(/\r?\n/).at(-1)?.trim().slice(0, 500);
        fail(new Error(`State command failed: ${program} ${why}${last ? ` (${last})` : ''}`));
      },
    ),
  );
}
