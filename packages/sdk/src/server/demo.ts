// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { BAD_INPUT, type ServerHandler } from './report.js';

export const runDemo: ServerHandler = async () => {
  console.error('tracedojo server demo is not built yet.');
  return BAD_INPUT;
};
