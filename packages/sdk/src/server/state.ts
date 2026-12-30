// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { boundedJson, type Json } from '../schema.js';
import { runStateCommand } from '../state-command.js';
import { expandRecord } from '../proxy/config.js';
import type { ServerConfig } from './config.js';

type JsonObject = { [key: string]: Json };

/** How a check restores and reads the server's real state. */
export interface ServerState {
  kind: 'commands' | 'sqlite';
  /** Put the state back to where each run starts. Absent when the config has no way to. */
  reset?: () => Promise<void>;
  /** The state as one JSON object. */
  probe: () => Promise<JsonObject>;
  /** Leave the state as it was found and drop anything kept on disk. */
  close: () => Promise<void>;
}

const isObject = (value: unknown): value is JsonObject =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** The state a config describes: commands, a SQLite file, or none. */
export function openState(config: Pick<ServerConfig, 'state'>, baseDir: string): ServerState | undefined {
  const state = config.state;
  if (!state) return undefined;
  const dir = resolve(baseDir, state.cwd ?? '.');
  if (state.sqlite) return sqliteState(resolve(dir, state.sqlite));
  const env = { ...process.env, ...expandRecord(state.env) };
  const { probe, reset } = state;
  return {
    kind: 'commands',
    ...(reset ? { reset: async () => void (await runStateCommand(reset, dir, env)) } : {}),
    async probe() {
      const parsed: unknown = JSON.parse(await runStateCommand(probe!, dir, env));
      if (!isObject(parsed)) throw new Error('The state probe must print one JSON object.');
      boundedJson(parsed, 100000);
      return parsed;
    },
    close: async () => undefined,
  };
}

type Sqlite = typeof import('node:sqlite');
let loaded: Promise<Sqlite> | undefined;

/** node:sqlite, without the experimental warning Node 22 prints on first use. */
function loadSqlite(): Promise<Sqlite> {
  return (loaded ??= (async () => {
    const emit = process.emitWarning;
    process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
      const text = typeof warning === 'string' ? warning : warning.message;
      if (/SQLite is an experimental feature/.test(text)) return;
      return (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
    }) as typeof process.emitWarning;
    try {
      return await import('node:sqlite');
    } finally {
      process.emitWarning = emit;
    }
  })());
}

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * A SQLite file as the state. The first reset keeps a copy of the database as
 * it was found; later resets put every table back to that copy, in place, so a
 * server that still has the file open keeps working. The probe reads every
 * table. close() puts the copy back once more and deletes it.
 */
function sqliteState(file: string): ServerState {
  const shown = relative(process.cwd(), file) || file;
  let copy: { dir: string; file: string } | undefined;

  const open = async () => {
    if (!existsSync(file))
      throw new Error(
        `The SQLite file ${shown} was not found. Start the server once so it creates the file, or fix state.sqlite.`,
      );
    const { DatabaseSync } = await loadSqlite();
    const db = new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout = 5000');
    return db;
  };
  type Db = Awaited<ReturnType<typeof open>>;
  const tables = (db: Db, schema = 'main') =>
    (
      db
        .prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name`)
        .all() as { name: string }[]
    ).map((row) => row.name);

  const restore = async () => {
    const db = await open();
    try {
      db.exec(`ATTACH DATABASE '${copy!.file.replace(/'/g, "''")}' AS tracedojo_copy`);
      const kept = new Set(tables(db, 'tracedojo_copy'));
      db.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE');
      try {
        // Triggers would fire on these deletes and inserts and write rows of
        // their own. They are dropped for the restore and put back in the
        // same transaction.
        const triggers = db
          .prepare("SELECT name, sql FROM main.sqlite_master WHERE type = 'trigger' AND sql IS NOT NULL")
          .all() as { name: string; sql: string }[];
        for (const trigger of triggers) db.exec(`DROP TRIGGER main.${quote(trigger.name)}`);
        for (const table of tables(db)) {
          db.exec(`DELETE FROM main.${quote(table)}`);
          if (!kept.has(table)) continue;
          // Generated columns cannot be written, so name the stored ones.
          const columns = (db.prepare(`PRAGMA main.table_xinfo(${quote(table)})`).all() as { name: string; hidden: number }[])
            .filter((column) => column.hidden === 0)
            .map((column) => quote(column.name))
            .join(', ');
          db.exec(`INSERT INTO main.${quote(table)} (${columns}) SELECT ${columns} FROM tracedojo_copy.${quote(table)}`);
        }
        // Row ID counters, so new rows get the IDs they got on the first run.
        const sequence = (schema: string) =>
          !!db.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE name = 'sqlite_sequence'`).get();
        if (sequence('main')) {
          db.exec('DELETE FROM main.sqlite_sequence');
          if (sequence('tracedojo_copy'))
            db.exec('INSERT INTO main.sqlite_sequence SELECT * FROM tracedojo_copy.sqlite_sequence');
        }
        for (const trigger of triggers) db.exec(trigger.sql);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } finally {
      db.close();
    }
  };

  return {
    kind: 'sqlite',
    async reset() {
      if (copy) return restore();
      const db = await open();
      try {
        const dir = await mkdtemp(join(tmpdir(), 'tracedojo-sqlite-'));
        copy = { dir, file: join(dir, 'copy.db') };
        db.exec(`VACUUM INTO '${copy.file.replace(/'/g, "''")}'`);
      } finally {
        db.close();
      }
    },
    async probe() {
      const db = await open();
      try {
        const state: JsonObject = {};
        for (const table of tables(db)) {
          const read = (order: string) => db.prepare(`SELECT * FROM ${quote(table)}${order}`).all();
          let rows;
          try {
            rows = read(' ORDER BY rowid');
          } catch {
            rows = read(''); // WITHOUT ROWID tables
          }
          state[table] = rows.map((row) =>
            Object.fromEntries(
              Object.entries(row).map(([key, value]): [string, Json] => [
                key,
                typeof value === 'bigint'
                  ? Number(value)
                  : value instanceof Uint8Array
                    ? { bytes: value.length }
                    : (value as Json),
              ]),
            ),
          );
        }
        try {
          boundedJson(state, 100000);
        } catch {
          throw new Error(
            `The SQLite file ${shown} holds too much to compare. Point state.sqlite at a small test database, or use state.probe to print only what the tools write.`,
          );
        }
        return state;
      } finally {
        db.close();
      }
    },
    async close() {
      if (!copy) return;
      try {
        if (existsSync(file)) await restore();
      } finally {
        await rm(copy.dir, { recursive: true, force: true });
        copy = undefined;
      }
    },
  };
}
