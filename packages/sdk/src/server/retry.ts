// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { BAD_INPUT, type ServerHandler } from './report.js';

export const runRetry: ServerHandler = async () => {
  console.error('tracedojo server retry is not built yet.');
  return BAD_INPUT;
};
