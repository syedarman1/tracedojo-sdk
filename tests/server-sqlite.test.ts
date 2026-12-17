// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { parseServerConfig } from '../packages/sdk/src/server/config.js';
import { runRetryCheck } from '../packages/sdk/src/server/retry.js';
import { scanServer } from '../packages/sdk/src/server/scan.js';

const server = resolve('tests/fixtures/server/sqlite-server.mjs');

/** A database with one seeded task, as a user's test database would have. */
async function seeded(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'tracedojo-sqlite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'app.db');
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, key TEXT, status TEXT, created_at INTEGER);
    CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER, kind TEXT);
    INSERT INTO tasks (title, status, created_at) VALUES ('seed', 'todo', 1);
  `);
  db.close();
  return { dir, file };
}

const rows = (file: string, table: string) => {
  const db = new DatabaseSync(file);
  try {
    return db.prepare(`SELECT * FROM ${table}`).all();
  } finally {
    db.close();
  }
};

const config = (file: string, tools: Record<string, object>) =>
  parseServerConfig({
    schemaVersion: 'server/1',
    id: 'tasks',
    server: { command: [process.execPath, '--no-warnings', server], env: { DB_FILE: file } },
    state: { sqlite: file },
    retry: { tools },
  });

test('state.sqlite needs no scripts: an unkeyed write fails with the table that grew', async (t) => {
  const { dir, file } = await seeded(t);
  const report = await runRetryCheck(config(file, { add_task: { arguments: { title: 'Ship' } } }), { baseDir: dir });
  assert.deepEqual(report.cases.map((c) => c.verdict), ['fail', 'fail']);
  assert.match(report.cases[0]!.reason, /After one call \/tasks had 2 items\. After a lost reply and a retry it had 3\./);
});

test('state.sqlite passes a keyed write, though a number in the row differs on every call', async (t) => {
  const { dir, file } = await seeded(t);
  const report = await runRetryCheck(
    config(file, { add_task: { arguments: { title: 'Ship', key: 'k1' } } }),
    { baseDir: dir },
  );
  assert.deepEqual(report.cases.map((c) => `${c.verdict}: ${c.reason}`).filter((line) => !line.startsWith('pass')), []);
  // The pass says what was left out and why, and which tables were read.
  assert.match(report.cases[0]!.reason, /\/tasks\/\*\/created_at/);
  assert.match(report.cases[0]!.reason, /differs between two identical calls/);
  assert.match(report.cases[0]!.reason, /Every table was read: events, tasks\./);
});

test('state.sqlite reads every table, so a repeat that only adds an event row fails', async (t) => {
  const { dir, file } = await seeded(t);
  const report = await runRetryCheck(
    config(file, { set_status: { arguments: { id: 1, status: 'done' } } }),
    { baseDir: dir },
  );
  assert.deepEqual(report.cases.map((c) => c.verdict), ['fail', 'fail']);
  assert.match(report.cases[0]!.reason, /\/events had 1 item\. After a lost reply and a retry it had 2\./);
});

test('state.sqlite puts the database back as it found it', async (t) => {
  const { dir, file } = await seeded(t);
  await runRetryCheck(config(file, { add_task: { arguments: { title: 'Ship' } } }), { baseDir: dir });
  assert.deepEqual(
    rows(file, 'tasks').map((row) => row.title),
    ['seed'],
  );
  assert.equal(rows(file, 'events').length, 0);
  // New rows start from the seeded ID again, as they did before the check.
  const db = new DatabaseSync(file);
  const next = db.prepare("INSERT INTO tasks (title) VALUES ('next')").run().lastInsertRowid;
  db.close();
  assert.equal(Number(next), 2);
});

test('state.sqlite works as the scan probe: a read-only tool that leaves the tables alone passes', async (t) => {
  const { dir, file } = await seeded(t);
  const report = await scanServer(
    parseServerConfig({
      schemaVersion: 'server/1',
      id: 'tasks',
      server: { command: [process.execPath, '--no-warnings', server], env: { DB_FILE: file } },
      state: { sqlite: file },
    }),
    { baseDir: dir },
  );
  const failed = report.cases.filter((c) => c.verdict === 'fail').map((c) => `${c.tool} ${c.case}: ${c.reason}`);
  assert.deepEqual(failed, []);
  assert.ok(report.cases.some((c) => c.tool === 'list_tasks' && c.verdict === 'pass'));
});

test('a state names either a SQLite file or commands, and the error says so', () => {
  const base = { schemaVersion: 'server/1', id: 'tasks', server: { command: ['node', 'server.mjs'] } };
  assert.throws(
    () => parseServerConfig({ ...base, state: { sqlite: 'app.db', probe: ['node', 'probe.mjs'] } }),
    /sqlite.*or.*probe/s,
  );
  assert.throws(() => parseServerConfig({ ...base, state: {} }), /sqlite.*or.*probe/s);
  assert.doesNotThrow(() => parseServerConfig({ ...base, state: { sqlite: 'app.db' } }));
});

test('a SQLite file that is not there is named, with what to do', async (t) => {
  const { dir } = await seeded(t);
  const missing = join(dir, 'nope', 'missing.db');
  const report = await runRetryCheck(
    parseServerConfig({
      schemaVersion: 'server/1',
      id: 'tasks',
      server: { command: [process.execPath, '--no-warnings', server], env: { DB_FILE: join(dir, 'app.db') } },
      state: { sqlite: missing },
      retry: { tools: { add_task: { arguments: { title: 'Ship' } } } },
    }),
    { baseDir: dir },
  );
  assert.deepEqual(report.cases.map((c) => c.verdict), ['inconclusive', 'inconclusive']);
  assert.match(report.cases[0]!.reason, /SQLite file .*missing\.db was not found/);
});

test('state.sqlite restores a database with triggers and foreign keys without firing them', async (t) => {
  const { dir, file } = await seeded(t);
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, what TEXT);
    CREATE TABLE notes (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id), body TEXT);
    CREATE TRIGGER task_added AFTER INSERT ON tasks BEGIN INSERT INTO audit (what) VALUES ('task ' || new.id); END;
    CREATE TRIGGER task_removed AFTER DELETE ON tasks BEGIN INSERT INTO audit (what) VALUES ('removed ' || old.id); END;
    INSERT INTO notes (task_id, body) VALUES (1, 'seed note');
  `);
  db.close();
  const report = await runRetryCheck(
    config(file, { add_task: { arguments: { title: 'Ship', key: 'k1' } } }),
    { baseDir: dir },
  );
  assert.deepEqual(report.cases.map((c) => c.verdict), ['pass', 'pass']);
  // One call writes one task and, through the trigger, one audit row.
  assert.equal((report.cases[0]!.stateBefore as { audit: unknown[] }).audit.length, 1);
  assert.equal(rows(file, 'audit').length, 0);
  assert.equal(rows(file, 'notes').length, 1);
  assert.equal(rows(file, 'tasks').length, 1);
  const after = new DatabaseSync(file);
  const triggers = after.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all();
  after.close();
  assert.deepEqual(triggers.map((row) => row.name), ['task_added', 'task_removed']);
});

test('state.sqlite: a write that only changes text says which columns to compare', async (t) => {
  const { dir, file } = await seeded(t);
  const report = await runRetryCheck(
    config(file, { rename_task: { arguments: { id: 1, title: 'Renamed' } } }),
    { baseDir: dir },
  );
  const reasons = report.cases.map((c) => `${c.verdict}: ${c.reason}`);
  assert.match(reasons[0]!, /^inconclusive: .*changed only text, at \/tasks\/0\/title.*"compare": \["\/tasks\/\*\/title"\]/);
});
