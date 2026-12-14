// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
// An MCP server that reads every request and never answers. PID_FILE gets its pid.
import { writeFileSync } from 'node:fs';

if (process.env.PID_FILE) writeFileSync(process.env.PID_FILE, String(process.pid));
process.stdin.resume();
setInterval(() => undefined, 1000);
