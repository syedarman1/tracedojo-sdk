// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
// `node slow-reply.mjs <server.mjs> [--http PORT]` runs a fixture server whose
// tools/call replies leave REPLY_DELAY_MS after the work is done. The work
// itself (the state write) is not delayed.
import { ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const delay = Number(process.env.REPLY_DELAY_MS ?? 0);
const later = (fn) => (delay ? setTimeout(fn, delay) : fn());
const isCallReply = (text) => /"result":\{.*"(content|isError)"/.test(text);

const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  if (isCallReply(String(chunk))) return later(() => write(chunk, ...rest)), true;
  return write(chunk, ...rest);
};
const end = ServerResponse.prototype.end;
ServerResponse.prototype.end = function (chunk, ...rest) {
  if (chunk && isCallReply(String(chunk))) return later(() => end.call(this, chunk, ...rest)), this;
  return end.call(this, chunk, ...rest);
};

await import(pathToFileURL(resolve(process.argv[2])).href);
