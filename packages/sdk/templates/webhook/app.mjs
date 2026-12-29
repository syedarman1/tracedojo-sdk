// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
//
// A small app that sells 100 credits and hears about payments by webhook.
// node app.mjs            the fixed app
// BUGGY=1 node app.mjs    adds the credits on every delivery
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';

const secret = process.env.WEBHOOK_SECRET ?? 'whsec_test';
const db = new DatabaseSync('credits.db');
db.exec(`
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, credits INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS payments (checkout_id TEXT PRIMARY KEY, user_id TEXT NOT NULL);
  INSERT OR IGNORE INTO users VALUES ('user_1', 0);
`);

function verified(header = '', body) {
  const { t, v1 = '' } = Object.fromEntries(header.split(',').map((part) => part.split('=')));
  const expected = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return v1.length === expected.length && timingSafeEqual(Buffer.from(v1), Buffer.from(expected));
}

function addCredits(checkout) {
  const user = checkout.client_reference_id;
  if (process.env.BUGGY === '1') {
    db.prepare('UPDATE users SET credits = credits + 100 WHERE id = ?').run(user);
    return;
  }
  // The payment and the credits are saved together. The primary key lets only
  // one delivery through, even when two arrive at the same moment, and it is
  // the checkout's ID, so a second event for the same payment is caught too.
  db.exec('BEGIN IMMEDIATE');
  try {
    const first = db.prepare('INSERT OR IGNORE INTO payments VALUES (?, ?)').run(checkout.id, user).changes === 1;
    if (first) db.prepare('UPDATE users SET credits = credits + 100 WHERE id = ?').run(user);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  if (!verified(request.headers['stripe-signature'], body)) return response.writeHead(400).end();
  const event = JSON.parse(body);
  if (event.type === 'checkout.session.completed') addCredits(event.data.object);
  response.writeHead(200).end();
}).listen(Number(process.env.PORT ?? 4242), '127.0.0.1', function () {
  console.log(`Credits app: http://127.0.0.1:${this.address().port}/webhook`);
});
