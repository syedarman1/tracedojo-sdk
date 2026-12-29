// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
//
// A credits and subscription app for the webhook tests. FLAWS is a comma list:
//   none-seen    no dedupe at all
//   race         looks for the event, waits, then records it
//   event-id     dedupes on the event ID, not the payment
//   late         applies whatever subscription status arrived last
//   log          appends a row per delivery, and nothing else is wrong
//   ledger       appends a credit row per delivery that holds the event ID
//   memory       remembers payments in memory, not in the database
//   queue        answers 200 and does the work 300 ms later
//   busy         answers 409 while another delivery is running
//   refuse       answers 500 to a repeat
//   deaf         answers 200 and does nothing
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';

const flaws = new Set((process.env.FLAWS ?? '').split(',').filter(Boolean));
const db = new DatabaseSync(process.env.DB_FILE);
db.exec(`
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, credits INTEGER, status TEXT, status_at INTEGER, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS payments (key TEXT PRIMARY KEY, receipt TEXT);
  CREATE TABLE IF NOT EXISTS deliveries (id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT, amount INTEGER);
  INSERT OR IGNORE INTO users VALUES ('u1', 0, 'none', 0, 'never');
`);
const memory = new Set();
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
let running = 0;

function verified(headers, body) {
  const secret = 'test_secret';
  const same = (a, b) => a.length === b?.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const hmac = (text, encoding, key = secret) => createHmac('sha256', key).update(text).digest(encoding);
  if (headers['stripe-signature']) {
    const { t, v1 } = Object.fromEntries(headers['stripe-signature'].split(',').map((part) => part.split('=')));
    return Math.abs(Date.now() / 1000 - Number(t)) < 300 && same(hmac(`${t}.${body}`, 'hex'), v1);
  }
  if (headers['x-hub-signature-256'])
    return !!headers['x-github-delivery'] && same(`sha256=${hmac(body, 'hex')}`, headers['x-hub-signature-256']);
  if (headers['x-shopify-hmac-sha256'])
    return !!headers['x-shopify-webhook-id'] && same(hmac(body, 'base64'), headers['x-shopify-hmac-sha256']);
  if (headers['webhook-signature']) {
    const signed = `${headers['webhook-id']}.${headers['webhook-timestamp']}.${body}`;
    return same(`v1,${hmac(signed, 'base64', Buffer.from(secret, 'base64'))}`, headers['webhook-signature']);
  }
  return process.env.UNSIGNED === '1';
}

const fresh = (key) => db.prepare('INSERT OR IGNORE INTO payments VALUES (?, ?)').run(key, `r_${Math.random()}`).changes === 1;

async function apply(event, id) {
  const object = event.data.object;
  if (flaws.has('log') || flaws.has('ledger'))
    db.prepare('INSERT INTO deliveries (event_id, amount) VALUES (?, ?)').run(id, 100);
  if (flaws.has('ledger')) return true;
  if (event.type === 'checkout.session.completed') {
    let apply;
    if (flaws.has('none-seen')) apply = true;
    else if (flaws.has('memory')) apply = !memory.has(object.id) && !!memory.add(object.id);
    else if (flaws.has('race')) {
      apply = !db.prepare('SELECT 1 FROM payments WHERE key = ?').get(object.id);
      await wait(50);
      if (apply) fresh(object.id);
    } else apply = fresh(flaws.has('event-id') ? id : object.id);
    if (!apply && flaws.has('refuse')) return false;
    if (apply) db.prepare("UPDATE users SET credits = credits + 100 WHERE id = 'u1'").run();
  } else {
    const newer = flaws.has('late') ? '' : ' AND status_at <= $at';
    db.prepare(`UPDATE users SET status = $status, status_at = ${flaws.has('late') ? '0' : '$at'} WHERE id = 'u1'${newer}`).run(
      flaws.has('late') ? { $status: object.status } : { $status: object.status, $at: event.created },
    );
  }
  db.prepare("UPDATE users SET updated_at = datetime('now')").run();
  return true;
}

createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  const answer = (code) => response.writeHead(code).end();
  if (!verified(request.headers, body)) return answer(400);
  if (flaws.has('deaf')) return answer(200);
  if (flaws.has('busy') && running) return answer(409);
  running++;
  try {
    const event = JSON.parse(body);
    const id = event.id ?? request.headers['x-github-delivery'] ?? request.headers['webhook-id'];
    if (flaws.has('queue')) {
      setTimeout(() => void apply(event, id), 300);
      return answer(200);
    }
    if (flaws.has('busy')) await wait(40);
    answer((await apply(event, id)) ? 200 : 500);
  } finally {
    running--;
  }
}).listen(0, '127.0.0.1', function () {
  console.log(`listening http://127.0.0.1:${this.address().port}/webhook`);
});
