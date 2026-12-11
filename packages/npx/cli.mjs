#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import { readFileSync } from 'node:fs';

// Tell the SDK which wrapper version is running, so the commands it prints
// (for example after `demo`) are pinned to this same version.
try {
  const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
  globalThis[Symbol.for('tracedojo.launcher')] = `tracedojo@${version}`;
} catch {}
await import('@tracedojo/sdk/cli');
