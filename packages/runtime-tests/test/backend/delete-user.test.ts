import { SELF, env as providedEnv } from 'cloudflare:test';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../../backend/src/types';
import { sealCredential } from '../../../backend/src/lib/google-calendar-credentials';
import { USER_ID_COLUMNS } from '../../../backend/src/lib/user-id-columns';
import { BASE, json, seedApp, seedUser, session } from './helpers';

const env = providedEnv as unknown as Env;

// #731: operator-run deletion of a whole PAS account, on real D1 (every migration) and real R2.
// All people are synthetic. `fill` puts one row in every listed column for the person and for a
// bystander, so a column the deletion misses, or a row of someone else's it touches, fails here.

const PERSON = 'gh:731';
const OTHER = 'gh:732';
const OWNER = 'gh:733'; // owns the apps
const LOGIN: Record<string, string> = { [PERSON]: 'synthetic-person', [OTHER]: 'synthetic-other' };
const EMAIL: Record<string, string> = { [PERSON]: 'person@example.test', [OTHER]: 'other@example.test' };

type Row = Record<string, unknown>;
interface ColumnInfo { name: string; type: string; notnull: number; dflt_value: string | null; pk: number }
const all = async <T = Row>(sql: string, ...args: unknown[]) => (await env.DB.prepare(sql).bind(...args).all<T>()).results;
const tables = async () => (await all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY name")).map((t) => t.name);

// Values a CHECK, a foreign key or the deletion's own rules need. Everything else gets a filler of its type.
const FIXED: Record<string, Row> = {
  account_invitations: { role: 'member', account_id: 'acct-team' },
  account_memberships: { role: 'member', account_id: 'acct-team' },
  accounts: { kind: 'team' },
  app_access_grants: { role: 'viewer', account_id: 'acct-team' },
  app_entitlements: { status: 'active' },
  app_incidents: { state: 'firing' },
  app_ownership_transfers: { kind: 'transfer', status: 'accepted' },
  app_promoter_events: { actor_kind: 'self' },
  app_purchases: { mode: 'one_time', status: 'paid' },
  app_referral_attributions: { status: 'confirmed' },
  app_reliability_objectives: { target: 0.9 },
  engagements: { status: 'completed', payout_month: '2026-01' },
  native_grants: { capability: 'location' },
  native_relays: { status: 'idle' },
  provision_operations: { status: 'completed' },
  submissions: { status: 'published' },
  user_verified_emails: { method: 'provider_claim' },
};
// The person's own value per kind of column.
const valueFor = (user: string, match?: string) =>
  match === 'github_login' ? LOGIN[user]! : match === 'email' ? EMAIL[user]! : match === 'user_prefixed' ? `user:${user}` : user;

const skipped = (table: string) => table.startsWith('google_') || ['users', 'apps', 'agent_projects'].includes(table);
let serial = 0;

/** One row in `table` with `column` naming `user`; every other person column names a bystander of its own. */
async function insert(table: string, column: string, value: string): Promise<void> {
  const n = ++serial;
  const info = await all<ColumnInfo>(`PRAGMA table_info("${table}")`);
  const people = new Set(USER_ID_COLUMNS.filter((c) => c.table === table && c.action !== 'other').map((c) => c.column));
  const bystander = `gh:bystander-${n}`;
  await seedUser(bystander);
  const row: Row = {};
  for (const c of info) {
    const fixed = FIXED[table]?.[c.name];
    if (c.name === column) row[c.name] = value;
    else if (fixed !== undefined) row[c.name] = fixed;
    else if (people.has(c.name) && (c.notnull || c.pk)) row[c.name] = bystander;
    else if (c.name === 'app_id') {
      row.app_id = `synthetic-${n}`;
      await seedApp(`synthetic-${n}`, OWNER);
    } else if (c.type === 'INTEGER' && c.pk && info.filter((x) => x.pk).length === 1) continue;
    else if (c.name === 'device_id') {
      await env.DB.prepare("INSERT INTO native_devices (id, user_id, label, token_hash, created_at, expires_at) VALUES (?, ?, 'Synthetic phone', ?, 1, 2)").bind(`device-${n}`, bystander, `hash-${n}`).run();
      row.device_id = `device-${n}`;
    } else if ((c.notnull || c.pk) && c.dflt_value === null) row[c.name] = /INT|REAL/.test(c.type) ? 1 : c.type === 'BLOB' ? new Uint8Array([1]) : `${c.name}-${n}`;
  }
  // Exactly one target.
  if (table === 'account_invitations' && column !== 'target_user_id' && column !== 'target_email') row.target_user_id = bystander;
  if (table === 'accounts' && column === 'personal_user_id') row.kind = 'personal';
  const names = Object.keys(row);
  try {
    await env.DB.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).bind(...Object.values(row)).run();
  } catch (e) { throw new Error(`seeding ${table}.${column}: ${(e as Error).message}`); }
}

async function connectGoogle(user: string, subject: string, refreshToken: string, context?: { appId: string; contextKey: string }) {
  const s = await sealCredential(env, { userId: user, subject, version: 1, refreshToken, accessToken: 'synthetic', expiresAt: 1, ...context });
  if (context) {
    await env.DB.prepare("INSERT INTO google_calendar_context_accounts (app_id, user_id, context_key, version, status, google_subject, email, credential_ct, credential_dek, credential_iv, updated_at) VALUES (?, ?, ?, 1, 'connected', ?, 'booking@example.test', ?, ?, ?, 1)")
      .bind(context.appId, user, context.contextKey, subject, s.keyCiphertext, s.dekWrapped, s.iv).run();
    await env.DB.prepare("INSERT INTO google_calendar_context_grants (id, app_id, user_id, context_key, account_version, authorization_version, calendar_id, calendar_name, created_at) VALUES (?, ?, ?, ?, 1, 1, 'c', 'Synthetic', 1)").bind(crypto.randomUUID(), context.appId, user, context.contextKey).run();
    await env.DB.prepare("INSERT INTO google_calendar_context_oauth_states (state_hash, app_id, user_id, context_key, email_hint, account_version, callback_url, return_to, expires_at, capabilities_json, contract_hash) VALUES (?, ?, ?, ?, 'booking@example.test', 1, '/', '/', 1, '[]', 'x')").bind(crypto.randomUUID(), context.appId, user, context.contextKey).run();
    return;
  }
  await env.DB.prepare("INSERT INTO google_calendar_accounts (user_id, version, status, google_subject, email, credential_ct, credential_dek, credential_iv, updated_at) VALUES (?, 1, 'connected', ?, ?, ?, ?, ?, 1)").bind(user, subject, EMAIL[user], s.keyCiphertext, s.dekWrapped, s.iv).run();
  await env.DB.prepare('INSERT INTO google_calendar_app_authorizations (app_id, user_id, account_version) VALUES (?, ?, 1)').bind('diary', user).run();
  await env.DB.prepare("INSERT INTO google_calendar_grants (id, app_id, user_id, account_version, calendar_id, calendar_name, created_at) VALUES (?, 'diary', ?, 1, 'c', 'Synthetic', 1)").bind(crypto.randomUUID(), user).run();
  await env.DB.prepare("INSERT INTO google_calendar_oauth_states (state_hash, app_id, user_id, account_version, callback_url, return_to, expires_at) VALUES (?, 'diary', ?, 1, '/', '/', 1)").bind(crypto.randomUUID(), user).run();
}

async function fill(user: string) {
  for (const c of USER_ID_COLUMNS.filter((x) => x.action !== 'other' && !skipped(x.table))) await insert(c.table, c.column, valueFor(user, c.match));
  await seedUser(`cred:child-of-${LOGIN[user]}`);
  await env.DB.prepare('UPDATE users SET created_by = ? WHERE id = ?').bind(user, `cred:child-of-${LOGIN[user]}`).run();
  for (const key of FILES(user)) await env.STORAGE.put(key, 'x');
  await connectGoogle(user, `subject-${user}`, `refresh-${user}`);
  await connectGoogle(user, `booking-${user}`, `refresh-booking-${user}`, { appId: 'diary', contextKey: 'brand' });
}
const FILES = (user: string) => [`diary/${user}/id.pdf`, `diary/_public/u/${user}/a.jpg`, `diary/_review/u/${user}/p.pdf`, `retired-app/${user}/old.txt`];

const objects = async () => (await env.STORAGE.list()).objects.map((o) => o.key).sort();
/** Every row of every table, as text. */
async function snapshot(): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const t of await tables()) out[t] = (await all(`SELECT rowid AS _rowid, * FROM ${t} ORDER BY rowid`)).map((r) => JSON.stringify(r));
  return out;
}
const holding = async (table: string, column: string, value: string) => (await all<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE lower(${column}) = lower(?)`, value))[0]!.n;

/** What Google was asked, and whether the credential was still stored at that moment. */
let google: { token: string; credentialStored: boolean }[] = [];
let googleStatus = 200;

const request = async (user: string, body?: unknown, roles = ['user', 'admin'], as = 'gh:admin') =>
  SELF.fetch(`${BASE}/v1/admin/users/${encodeURIComponent(user)}/delete`, json('POST', body, await session(as, { roles })));
const confirmed = { confirm: `delete ${PERSON}` };

// Storage is shared between files and some of these tables refuse deletes, so cleaning up lifts the triggers.
let baseline: Record<string, number[]> = {};
async function clean() {
  const triggers = await all<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'");
  const names = await tables();
  await env.DB.batch([
    env.DB.prepare('PRAGMA defer_foreign_keys = ON'),
    ...triggers.map((t) => env.DB.prepare(`DROP TRIGGER ${t.name}`)),
    ...names.map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE rowid NOT IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(baseline[t]))),
    ...triggers.map((t) => env.DB.prepare(t.sql)),
  ]);
  const keys = await objects();
  if (keys.length) await env.STORAGE.delete(keys);
}

beforeAll(async () => {
  for (const t of await tables()) baseline[t] = (await all<{ r: number }>(`SELECT rowid AS r FROM ${t}`)).map((x) => x.r);
});
beforeEach(async () => {
  serial = 0; google = []; googleStatus = 200;
  const real = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (String(input) !== 'https://oauth2.googleapis.com/revoke') return real(input, init);
    const stored = await all("SELECT 1 FROM google_calendar_accounts WHERE user_id = ? AND credential_ct IS NOT NULL", PERSON);
    google.push({ token: (init!.body as URLSearchParams).get('token')!, credentialStored: stored.length === 1 });
    return new Response('{}', { status: googleStatus });
  });
  for (const u of [PERSON, OTHER, OWNER]) await seedUser(u, LOGIN[u]);
  for (const u of [PERSON, OTHER]) await env.DB.prepare('UPDATE users SET email = ? WHERE id = ?').bind(EMAIL[u], u).run();
  await seedApp('diary', OWNER);
  await env.DB.prepare("INSERT INTO app_connectors (app_id, name, kind, modes, events, created_at) VALUES ('diary', 'calendar', 'google_calendar', '[\"oauth\"]', '[]', 1)").run();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO accounts (id, kind, name, slug, status, created_by, created_at, updated_at) VALUES ('acct-team', 'team', 'Synthetic team', 'synthetic-team', 'provisioning', ?, 1, 1)").bind('gh:founder'),
    env.DB.prepare("INSERT INTO account_memberships (account_id, user_id, role, status, created_by, created_at, updated_at) VALUES ('acct-team', 'gh:founder', 'owner', 'active', 'gh:founder', 1, 1)"),
    env.DB.prepare("UPDATE accounts SET status = 'active' WHERE id = 'acct-team'"),
  ]);
});
afterEach(async () => { vi.restoreAllMocks(); await clean(); });
afterAll(async () => { baseline = {}; });

describe('operator-run account deletion (#731)', () => {
  it('is for platform admins, needs an exact confirmation, and only accepts a person', async () => {
    await insert('kv', 'user_id', PERSON);
    const before = await snapshot();
    expect((await SELF.fetch(`${BASE}/v1/admin/users/${PERSON}/delete`, json('POST', confirmed))).status).toBe(401);
    expect((await request(PERSON, confirmed, ['user', 'creator'])).status).toBe(403);
    expect((await request(PERSON, confirmed, ['user'], PERSON)).status).toBe(403);
    for (const confirm of [true, 'delete', PERSON, `delete ${OTHER}`, null]) expect((await request(PERSON, { confirm })).status).toBe(400);
    for (const id of ['_public', 'system:worker', 'review:apple', 'test:synthetic', 'gh:1/x', 'gh:']) expect((await request(id, { confirm: `delete ${id}` })).status).toBe(400);
    expect(await snapshot()).toEqual(before);
  });

  it('by default only reports: counts per column, files, apps to check, and nothing is written or revoked', async () => {
    await fill(PERSON); await fill(OTHER);
    const before = await snapshot(); const stored = await objects();
    const res = await request(PERSON);
    expect(res.status).toBe(200);
    const report = await res.json<{ dry_run: boolean; user_exists: boolean; blockers: unknown[]; rows: { table: string; column: string; action: string; rows: number; reason?: string }[]; files: number; google_identities: number; mcp_connections: unknown; apps_to_check: string[]; confirm_with: string }>();
    expect(report).toMatchObject({ dry_run: true, user_exists: true, blockers: [], files: 4, google_identities: 2, mcp_connections: { found: 1, revoked: 0, failed: false }, confirm_with: `delete ${PERSON}` });
    const reported = report.rows.map((r) => `${r.table}.${r.column}`);
    expect(reported.sort()).toEqual(USER_ID_COLUMNS.filter((c) => c.action !== 'other' && c.action !== 'refuse').map((c) => `${c.table}.${c.column}`).sort());
    expect(report.rows.filter((r) => r.action === 'keep').every((r) => r.reason)).toBe(true);
    expect(report.apps_to_check).toEqual(expect.arrayContaining(['diary', 'retired-app']));
    expect(await snapshot()).toEqual(before);
    expect(await objects()).toEqual(stored);
    expect(google).toEqual([]);
  });

  it('deletes or anonymises every listed column, revokes every Google identity first, and leaves others untouched', async () => {
    await fill(PERSON); await fill(OTHER); const before = await snapshot();
    const res = await request(PERSON, confirmed);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ dry_run: false, files: 4, google: { revoked: 2, in_use: 0, failed: 0 }, mcp_connections: { found: 1, revoked: 1, failed: false }, rows_left: [] });

    // Shared and app-context credentials, each asked while the credential was still stored.
    expect(google.map((g) => g.token).sort()).toEqual([`refresh-${PERSON}`, `refresh-booking-${PERSON}`].sort());
    expect(google.every((g) => g.credentialStored)).toBe(true);

    for (const c of USER_ID_COLUMNS) {
      const left = await holding(c.table, c.column, valueFor(PERSON, c.match));
      if (c.action === 'delete' || c.action === 'anonymise') expect(left, `${c.table}.${c.column}`).toBe(0);
      if (c.action === 'keep') expect(left, `${c.table}.${c.column}`).toBeGreaterThan(0);
    }
    expect(await objects()).toEqual(FILES(OTHER).sort());

    const after = await snapshot();
    // Anonymising keeps the row: a table nothing is deleted from loses none.
    const deletedFrom = new Set(USER_ID_COLUMNS.filter((c) => c.action === 'delete').map((c) => c.table));
    for (const t of new Set(USER_ID_COLUMNS.map((c) => c.table).filter((x) => !deletedFrom.has(x)))) expect(after[t]!.length, t).toBeGreaterThanOrEqual(before[t]!.length);
    expect(await holding('users', 'id', `cred:child-of-${LOGIN[PERSON]}`)).toBe(1);
    const own = (r: string) => r.includes(PERSON) || r.includes(LOGIN[PERSON]!) || r.includes(EMAIL[PERSON]!);
    // app_tools_stamp is a version counter a trigger moves when `app_tools.updated_by` changes.
    for (const t of Object.keys(before).filter((x) => x !== 'app_tools_stamp')) {
      // Every row seeded for the bystander, and every row that does not name the person, is as it was.
      // (Markers, audit events and the account tables gain rows; nothing else may.)
      const mustStay = before[t]!.filter((r) => !own(r));
      expect(after[t], t).toEqual(expect.arrayContaining(mustStay));
      if (!['per_app_deleted_users', 'account_audit_events', 'app_promoter_events', 'app_referral_events'].includes(t)) expect(after[t]!.length, t).toBeLessThanOrEqual(before[t]!.length);
    }

    // The audit record names the account and the admin by ID only.
    const audit = (await all<{ actor_id: string; target_id: string }>("SELECT * FROM account_audit_events WHERE action = 'user.delete'"));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_id: 'gh:admin', target_id: PERSON });
    expect(JSON.stringify(audit)).not.toMatch(/synthetic-person|example\.test/);

    // Running it again is harmless and still says which apps to check.
    const again = await (await request(PERSON, confirmed)).json<{ apps_to_check: string[] }>();
    expect(again).toMatchObject({ user_exists: false, files: 0, google: { revoked: 0, in_use: 0, failed: 0 }, rows_left: [] });
    expect(again.apps_to_check).toEqual(expect.arrayContaining(['diary', 'retired-app']));
  });

  it('continues when Google fails, and does not end access another person still uses', async () => {
    await connectGoogle(PERSON, 'shared-identity', 'refresh-shared');
    await connectGoogle(OTHER, 'shared-identity', 'refresh-other');
    await connectGoogle(PERSON, 'booking', 'refresh-booking', { appId: 'diary', contextKey: 'brand' });
    googleStatus = 503;
    const res = await request(PERSON, confirmed);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ google: { revoked: 0, in_use: 1, failed: 1 }, rows_left: [] });
    expect(google.map((g) => g.token)).toEqual(['refresh-booking']);
    expect(await holding('users', 'id', PERSON)).toBe(0);
    expect(await all("SELECT status, google_subject FROM google_calendar_accounts")).toEqual([{ status: 'connected', google_subject: 'shared-identity' }]);
  });

  it('keeps every row when a step fails, and a second run completes', async () => {
    await insert('kv', 'user_id', PERSON); await insert('team_members', 'invited_by', PERSON);
    await env.STORAGE.put(`diary/${PERSON}/id.pdf`, 'x');
    const before = await snapshot();
    const failing = vi.spyOn(env.STORAGE, 'delete').mockRejectedValueOnce(new Error('R2 unavailable'));
    expect((await request(PERSON, confirmed)).status).toBe(500);
    expect(failing).toHaveBeenCalled();
    expect((await snapshot()).kv).toEqual(before.kv);
    expect(await objects()).toEqual([`diary/${PERSON}/id.pdf`]);

    // The last statement of the database step fails: none of it is applied.
    await env.DB.prepare("CREATE TRIGGER synthetic_failure BEFORE DELETE ON users BEGIN SELECT RAISE(ABORT, 'synthetic'); END").run();
    expect((await request(PERSON, confirmed)).status).toBe(500);
    await env.DB.prepare('DROP TRIGGER synthetic_failure').run();
    for (const t of ['kv', 'team_members', 'users', 'per_app_deleted_users', 'account_audit_events']) expect((await snapshot())[t], t).toEqual(before[t]);

    const res = await request(PERSON, confirmed);
    expect(await res.json()).toMatchObject({ user_exists: true, rows_left: [] });
    expect(await holding('users', 'id', PERSON)).toBe(0);
  });

  it('deletes a personal account that is the person\'s own, and leaves the team they only joined', async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO accounts (id, kind, name, slug, status, personal_user_id, created_by, created_at, updated_at) VALUES ('acct-own', 'personal', 'Synthetic Person', 'p-own', 'provisioning', ?1, ?1, 1, 1)").bind(PERSON),
      env.DB.prepare("INSERT INTO account_memberships (account_id, user_id, role, status, created_by, created_at, updated_at) VALUES ('acct-own', ?1, 'owner', 'active', ?1, 1, 1)").bind(PERSON),
      env.DB.prepare("UPDATE accounts SET status = 'active' WHERE id = 'acct-own'"),
    ]);
    await insert('account_memberships', 'user_id', PERSON);
    expect((await request(PERSON, confirmed)).status).toBe(200);
    const [own] = await all("SELECT status, name, slug, personal_user_id, created_by FROM accounts WHERE id = 'acct-own'");
    expect(own).toMatchObject({ status: 'deleted', name: 'Deleted account' });
    expect(JSON.stringify(own)).not.toContain('731');
    expect(await all('SELECT user_id FROM account_memberships ORDER BY user_id')).toEqual([{ user_id: 'gh:founder' }]);
  });

  describe('refuses, changing nothing, while something must be settled first', () => {
    const cases: [string, string, () => Promise<unknown>][] = [
      ['owns_apps', 'mine', () => seedApp('mine', PERSON)],
      ['owns_projects', 'draft', () => env.DB.prepare("INSERT INTO agent_projects (slug, owner_id, name, created_at) VALUES ('draft', ?, 'Draft', 1)").bind(PERSON).run()],
      ['only_owner_of_team', 'acct-mine', () => env.DB.batch([
        env.DB.prepare("INSERT INTO accounts (id, kind, name, slug, status, created_by, created_at, updated_at) VALUES ('acct-mine', 'team', 'Mine', 'mine', 'provisioning', ?, 1, 1)").bind(PERSON),
        env.DB.prepare("INSERT INTO account_memberships (account_id, user_id, role, status, created_by, created_at, updated_at) VALUES ('acct-mine', ?1, 'owner', 'active', ?1, 1, 1)").bind(PERSON),
      ])],
      ['open_ownership_transfer', 'diary', () => env.DB.prepare("INSERT INTO app_ownership_transfers (app_id, from_user, to_user, kind, status) VALUES ('diary', ?, ?, 'transfer', 'pending')").bind(OWNER, PERSON).run()],
      ['renewing_subscription', 'sub_synthetic', () => env.DB.prepare("INSERT INTO subscriptions (user_id, stripe_customer_id, stripe_subscription_id, status, created_at, updated_at) VALUES (?, 'cus_synthetic', 'sub_synthetic', 'active', 1, 1)").bind(PERSON).run()],
      ['renewing_subscription', 'purchase-1', async () => {
        await insert('app_purchases', 'buyer_user_id', PERSON);
        await env.DB.prepare("UPDATE app_purchases SET id = 'purchase-1', stripe_subscription_id = 'sub_app'").run();
      }],
      ['unsettled_money', PERSON, () => env.DB.prepare('INSERT INTO client_balances (user_id, balance_cents, created_at, updated_at) VALUES (?, 500, 1, 1)').bind(PERSON).run()],
      ['unsettled_money', 'eng-1', () => env.DB.prepare("INSERT INTO engagements (id, client_id, developer_id, status, prompt_rate_cents, total_dev_earned_cents, created_at, updated_at) VALUES ('eng-1', ?, ?, 'completed', 1, 100, 1, 1)").bind(OTHER, PERSON).run()],
    ];
    it.each(cases)('%s (%s)', async (code, id, seed) => {
      await seed();
      await env.STORAGE.put(`diary/${PERSON}/id.pdf`, 'x');
      const before = await snapshot();
      const res = await request(PERSON, confirmed);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: 'account_not_deletable', blockers: [{ code, ids: [id] }] });
      expect(await snapshot()).toEqual(before);
      expect(await objects()).toHaveLength(1);
      expect(await (await request(PERSON)).json()).toMatchObject({ dry_run: true, blockers: [{ code }] });
    });

    it('platform_admin', async () => {
      const res = await request('gh:admin', { confirm: 'delete gh:admin' });
      expect(res.status).toBe(409);
      // Other files seed apps for this admin, so it can have further blockers.
      expect((await res.json<{ blockers: unknown[] }>()).blockers).toContainEqual({ code: 'platform_admin', ids: ['gh:admin'] });
    });
  });
});
