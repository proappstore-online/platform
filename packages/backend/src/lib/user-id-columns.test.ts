import { describe, expect, it } from 'vitest';
import { sqliteD1 } from '../sqlite-d1.js';
import { USER_ID_COLUMNS } from './user-id-columns.js';

type Db = ReturnType<typeof sqliteD1>['sql'];

// A column whose name could identify a person: any role a person can have, or an address or sign-in name.
const PERSON_SHAPED = /(^|_)(user|users|uid|login|email|address|subject|subjects|actor|creator|owner|developer|client|buyer|sender|reviewer|inviter|invitee|publisher|author|authors|person|member|principal|recipient|requester|holder|by)(_id|_ids|_login|_json)?$/;

interface Column { name: string; fkToUsers: boolean }
function columns(db: Db): Column[] {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
  return tables.flatMap(({ name }) => {
    const fks = (db.prepare(`PRAGMA foreign_key_list("${name}")`).all() as { from: string; table: string }[]).filter((f) => f.table === 'users').map((f) => f.from);
    return (db.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[]).map((c) => ({ name: `${name}.${c.name}`, fkToUsers: fks.includes(c.name) }));
  });
}

/** Tables with a trigger that refuses every update. */
function appendOnlyTables(db: Db): Set<string> {
  const triggers = db.prepare("SELECT tbl_name, sql FROM sqlite_master WHERE type = 'trigger'").all() as { tbl_name: string; sql: string }[];
  return new Set(triggers.filter(({ sql }) => /\bBEFORE\s+UPDATE\s+ON\b/i.test(sql) && !/\bWHEN\b/i.test(sql) && /RAISE\s*\(\s*ABORT/i.test(sql)).map((t) => t.tbl_name));
}

/** Every reason the list does not cover `db`'s schema; empty when it is complete. */
function problems(db: Db, list: typeof USER_ID_COLUMNS = USER_ID_COLUMNS): string[] {
  const all = columns(db);
  const listed = list.map((c) => `${c.table}.${c.column}`);
  const appendOnly = appendOnlyTables(db);
  return [
    ...all.filter((c) => c.name === 'users.id' || c.fkToUsers || PERSON_SHAPED.test(c.name.split('.')[1]!)).map((c) => c.name)
      .filter((c) => listed.filter((l) => l === c).length !== 1).map((c) => `unlisted or listed twice: ${c}`),
    ...listed.filter((l) => !all.some((c) => c.name === l)).map((l) => `no such column: ${l}`),
    ...list.filter((c) => appendOnly.has(c.table) && (c.action === 'delete' || c.action === 'anonymise')).map((c) => `append-only: ${c.table}.${c.column}`),
    ...list.filter((c) => ['keep', 'refuse', 'other'].includes(c.action) !== Boolean(c.reason)).map((c) => `needs a reason, or must not have one: ${c.table}.${c.column}`),
  ];
}

describe('user-ID column list (#731)', () => {
  it('lists every column of the current schema that could identify a person, exactly once', () => {
    expect(problems(sqliteD1().sql)).toEqual([]);
  });

  it.each([
    ['a user ID', 'CREATE TABLE app_widgets (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL)', 'app_widgets.user_id'],
    ['who did something', 'CREATE TABLE app_widgets (id INTEGER PRIMARY KEY, approved_by TEXT)', 'app_widgets.approved_by'],
    ['any reference to users, whatever its name', 'CREATE TABLE app_widgets (id INTEGER PRIMARY KEY, who TEXT REFERENCES users(id))', 'app_widgets.who'],
    ['a column added to a listed table', 'ALTER TABLE kv ADD COLUMN owner_id TEXT', 'kv.owner_id'],
  ])('fails on a new unlisted column: %s', (_what, sql, column) => {
    const db = sqliteD1().sql;
    db.exec(sql);
    expect(problems(db)).toEqual([`unlisted or listed twice: ${column}`]);
  });

  it('fails when an append-only record would be changed', () => {
    const changed = USER_ID_COLUMNS.map((c) => (c.table === 'app_promoter_events' ? { table: c.table, column: c.column, action: 'anonymise' as const } : c));
    expect(problems(sqliteD1().sql, changed)).toEqual(['append-only: app_promoter_events.actor_id']);
  });

  it('deletes the users row last', () => {
    expect(USER_ID_COLUMNS.at(-1)).toEqual({ table: 'users', column: 'id', action: 'delete' });
  });
});
