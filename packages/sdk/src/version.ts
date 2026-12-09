// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { readFileSync } from 'node:fs';

/** This SDK's version from its package.json, or 0.0.0 if it cannot be read. */
export const sdkVersion: string = (() => {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    );
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
})();
