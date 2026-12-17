// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
// A task app on SQLite, in the file DB_FILE names. add_task dedupes only when
// given a key. set_status writes an event row every time, even on a repeat.
// created_at is a number that differs on every call.
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(process.env.DB_FILE);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, key TEXT, status TEXT, created_at INTEGER);
  CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER, kind TEXT);
`);
const send = (body) => process.stdout.write(JSON.stringify(body) + '\n');
const text = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const tools = [
  {
    name: 'add_task',
    inputSchema: { type: 'object', properties: { title: { type: 'string' }, key: { type: 'string' } }, required: ['title'] },
  },
  {
    name: 'set_status',
    inputSchema: { type: 'object', properties: { id: { type: 'integer' }, status: { type: 'string', enum: ['todo', 'done'] } }, required: ['id', 'status'] },
  },
  {
    name: 'rename_task',
    inputSchema: { type: 'object', properties: { id: { type: 'integer' }, title: { type: 'string' } }, required: ['id', 'title'] },
  },
  { name: 'list_tasks', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
];
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  const result = (value) => send({ jsonrpc: '2.0', id: m.id, result: value });
  if (m.method === 'initialize')
    return result({ protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'Task App', version: '1' } });
  if (m.method === 'tools/list') return result({ tools });
  if (m.method === 'tools/call') {
    const args = m.params.arguments ?? {};
    if (m.params.name === 'add_task') {
      const old = args.key && db.prepare('SELECT id FROM tasks WHERE key = ?').get(args.key);
      if (old) return result(text({ id: old.id }));
      const row = db
        .prepare('INSERT INTO tasks (title, key, status, created_at) VALUES (?, ?, ?, ?)')
        .run(args.title, args.key ?? null, 'todo', Date.now() + Math.floor(Math.random() * 1e6));
      return result(text({ id: Number(row.lastInsertRowid) }));
    }
    if (m.params.name === 'set_status') {
      db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(args.status, args.id);
      db.prepare('INSERT INTO events (task_id, kind) VALUES (?, ?)').run(args.id, `status:${args.status}`);
      return result(text({ ok: true }));
    }
    if (m.params.name === 'rename_task') {
      db.prepare('UPDATE tasks SET title = ? WHERE id = ?').run(args.title, args.id);
      return result(text({ ok: true }));
    }
    if (m.params.name === 'list_tasks') return result(text(db.prepare('SELECT * FROM tasks').all()));
  }
  send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });
});
