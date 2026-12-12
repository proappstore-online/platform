import { SELF, env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../../../backend/src/types';
import { activeGrant } from '../../../backend/src/lib/google-calendar-data';
import { BASE, mockNetwork, seedApp, seedUser } from './helpers';

// #223: the daily prune deletes expired rate-limit ledger rows on real D1 and
// keeps every row a rate-limit check still reads. Units differ per table.
const LEDGERS = ['maps_usage', 'sms_usage', 'notification_log'] as const;
// #27: per-day / per-window rate-limit counters, pruned with the ledgers.
const COUNTERS = ['app_proxy_usage', 'app_proxy_usage_user', 'ai_daily_budget', 'license_validate_attempts', 'provision_attempts'] as const;
const count = async (t: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>())!.n;
const prune = () => SELF.fetch(`${BASE}/v1/internal/logs/prune`, { method: 'POST', headers: { 'X-Internal-Token': env.INTERNAL_TOKEN } });

beforeEach(async () => {
  mockNetwork();
  for (const t of [...LEDGERS, ...COUNTERS, 'webhook_deliveries', 'app_webhooks', 'scheduled_action_runs', 'scheduled_action_state']) await env.DB.prepare(`DELETE FROM ${t}`).run();
});

describe('rate-limit ledger retention against real D1', () => {
  it('deletes rows past retention; keeps in-window and just-inside-retention rows', async () => {
    const nowMs = Date.now();
    const nowS = Math.floor(nowMs / 1000);
    const old = 3 * 86_400; // seconds: past the 2-day retention
    const recent = 86_400; // seconds: older than every window, still inside retention
    for (const ts of [nowS - old, nowS - old - 60, nowS - recent, nowS - 30]) {
      await env.DB.prepare('INSERT INTO maps_usage (user_id, ts) VALUES (?, ?)').bind('gh:1', ts).run();
      await env.DB.prepare('INSERT INTO notification_log (sender_id, app_id, target_user_id, sent_at) VALUES (?, ?, ?, ?)').bind('gh:1', 'demo', 'gh:2', ts).run();
      await env.DB.prepare('INSERT INTO sms_usage (app_id, sent_at) VALUES (?, ?)').bind('demo', ts * 1000).run();
    }

    const res = await prune();
    expect(res.status).toBe(200);
    const body = await res.json() as { ledgerRowsDeleted: Record<string, number>; ledgerBacklog: boolean; ledgerErrors: Record<string, string> };
    expect(body.ledgerRowsDeleted).toMatchObject({ maps_usage: 2, sms_usage: 2, notification_log: 2 });
    expect(body.ledgerBacklog).toBe(false);
    expect(body.ledgerErrors).toEqual({});
    for (const t of LEDGERS) expect(await count(t)).toBe(2);

    // The in-window rows the limiters read are intact.
    const inWindow = await env.DB.prepare('SELECT COUNT(*) AS n FROM maps_usage WHERE ts > ?').bind(nowS - 3600).first<{ n: number }>();
    expect(inWindow!.n).toBe(1);
    const smsToday = await env.DB.prepare('SELECT COUNT(*) AS n FROM sms_usage WHERE sent_at >= ?').bind(nowMs - 60_000).first<{ n: number }>();
    expect(smsToday!.n).toBe(1);
  });

  it('is idempotent: a second run deletes nothing', async () => {
    await env.DB.prepare('INSERT INTO maps_usage (user_id, ts) VALUES (?, ?)').bind('gh:1', Math.floor(Date.now() / 1000) - 10).run();
    await prune();
    const body = await (await prune()).json() as { ledgerRowsDeleted: Record<string, number> };
    expect(body.ledgerRowsDeleted).toEqual({
      maps_usage: 0, sms_usage: 0, notification_log: 0, webhook_deliveries: 0, webhook_deliveries_orphaned: 0,
      app_proxy_usage: 0, app_proxy_usage_user: 0, ai_daily_budget: 0, license_validate_attempts: 0, provision_attempts: 0,
      scheduled_action_runs: 0, app_hook_deliveries: 0, app_worker_usage: 0, app_worker_invocations: 0,
      app_worker_deploys: 0, app_metric_buckets: 0, google_calendar_grants: 0, google_calendar_oauth_states: 0, google_calendar_context_grants: 0, google_calendar_context_oauth_states: 0,
    });
    expect(await count('maps_usage')).toBe(1);
  });
});

// #391: incident counters keep the app-log retention (30 days).
describe('incident counter retention against real D1', () => {
  it('deletes buckets older than 30 days and keeps recent ones', async () => {
    await env.DB.prepare('DELETE FROM app_metric_buckets').run();
    const day = 24 * 60 * 60 * 1000;
    const bucket = (ms: number) => Math.floor(ms / 300_000) * 300_000;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO app_metric_buckets (app_id, bucket_start, signal, n) VALUES ('demo', ?, 'server_5xx', 3)").bind(bucket(Date.now() - 31 * day)),
      env.DB.prepare("INSERT INTO app_metric_buckets (app_id, bucket_start, signal, n) VALUES ('demo', ?, 'server_5xx', 2)").bind(bucket(Date.now() - 29 * day)),
    ]);
    const body = await (await prune()).json() as { ledgerRowsDeleted: Record<string, number> };
    expect(body.ledgerRowsDeleted).toMatchObject({ app_metric_buckets: 1 });
    expect((await env.DB.prepare('SELECT n FROM app_metric_buckets').all()).results).toEqual([{ n: 2 }]);
  });
});

// #256: inbound-hook delivery rows (the de-dupe record) keep 14 days.
describe('hook delivery retention against real D1', () => {
  it('deletes deliveries older than 14 days and keeps recent ones', async () => {
    await env.DB.prepare('DELETE FROM app_hook_deliveries').run();
    const add = (id: string, receivedAt: number) => env.DB.prepare(
      "INSERT INTO app_hook_deliveries (id, app_id, hook, delivery_id, received_at, status) VALUES (?, 'demo', 'github', ?, ?, 'delivered')",
    ).bind(id, id, receivedAt).run();
    await add('old', Date.now() - 15 * 24 * 60 * 60 * 1000);
    await add('new', Date.now() - 13 * 24 * 60 * 60 * 1000);
    const body = await (await prune()).json() as { ledgerRowsDeleted: Record<string, number> };
    expect(body.ledgerRowsDeleted).toMatchObject({ app_hook_deliveries: 1 });
    expect((await env.DB.prepare('SELECT id FROM app_hook_deliveries').all()).results).toEqual([{ id: 'new' }]);
    await env.DB.prepare('DELETE FROM app_hook_deliveries').run();
  });
});

// #253: app-worker invocation records keep 30 days, like scheduled-action runs.
describe('app-worker invocation retention against real D1', () => {
  it('deletes invocation rows older than 30 days and keeps recent ones', async () => {
    await env.DB.prepare('DELETE FROM app_worker_invocations').run();
    const add = (id: string, startedAt: number) => env.DB.prepare(
      "INSERT INTO app_worker_invocations (id, app_id, event_id, type, attempt, status, started_at) VALUES (?, 'demo', ?, 'schedule', 1, 'succeeded', ?)",
    ).bind(id, id, startedAt).run();
    await add('old:1', Date.now() - 31 * 24 * 60 * 60 * 1000);
    await add('new:1', Date.now() - 60_000);
    const body = await (await prune()).json() as { ledgerRowsDeleted: Record<string, number> };
    expect(body.ledgerRowsDeleted).toMatchObject({ app_worker_invocations: 1 });
    expect((await env.DB.prepare('SELECT id FROM app_worker_invocations').all()).results).toEqual([{ id: 'new:1' }]);
    await env.DB.prepare('DELETE FROM app_worker_invocations').run();
  });
});

// #378: app-worker deploy records (refused OIDC deploys included) keep 30 days, but never an app's newest.
describe('app-worker deploy retention against real D1', () => {
  it('deletes deploy rows older than 30 days, keeping recent ones and each app\'s newest', async () => {
    await env.DB.prepare('DELETE FROM app_worker_deploys').run();
    const old = Date.now() - 31 * 24 * 60 * 60 * 1000;
    const add = (id: string, appId: string, createdAt: number) => env.DB.prepare(
      "INSERT INTO app_worker_deploys (id, app_id, repository, status, created_at) VALUES (?, ?, 'proappstore-online/x', 'refused', ?)",
    ).bind(id, appId, createdAt).run();
    await add('busy-old', 'busy', old);
    await add('busy-new', 'busy', Date.now() - 60_000);
    await add('quiet-older', 'quiet', old - 1000);
    await add('quiet-last', 'quiet', old); // old, but the quiet app's newest deploy
    const body = await (await prune()).json() as { ledgerRowsDeleted: Record<string, number> };
    expect(body.ledgerRowsDeleted).toMatchObject({ app_worker_deploys: 2 });
    expect(((await env.DB.prepare('SELECT id FROM app_worker_deploys ORDER BY id').all<{ id: string }>()).results ?? []).map((r) => r.id)).toEqual(['busy-new', 'quiet-last']);
    await env.DB.prepare('DELETE FROM app_worker_deploys').run();
  });
});

// #275: per-app per-day app-worker usage keeps 90 days, like the other usage counters.
describe('app-worker usage retention against real D1', () => {
  it('deletes usage days older than 90 days and keeps recent ones', async () => {
    await env.DB.prepare('DELETE FROM app_worker_usage').run();
    const day = (daysAgo: number) => new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    for (const d of [day(91), day(1)]) await env.DB.prepare("INSERT INTO app_worker_usage (app_id, day, invocations) VALUES ('demo', ?, 1)").bind(d).run();
    const body = await (await prune()).json() as { ledgerRowsDeleted: Record<string, number> };
    expect(body.ledgerRowsDeleted).toMatchObject({ app_worker_usage: 1 });
    expect((await env.DB.prepare('SELECT day FROM app_worker_usage').all()).results).toEqual([{ day: day(1) }]);
    await env.DB.prepare('DELETE FROM app_worker_usage').run();
  });
});

// #27: the webhook delivery log (full payloads, never read) keeps 7 days and
// drops rows whose webhook was deleted.
describe('webhook delivery log retention against real D1', () => {
  const addHook = (id: string) => env.DB.prepare(
    'INSERT INTO app_webhooks (id, app_id, event, url, secret) VALUES (?, ?, ?, ?, ?)',
  ).bind(id, 'demo', 'storage.uploaded', 'https://hooks.example.com/in', 's3cret').run();
  const addDelivery = (id: string, webhookId: string, createdAt: number) => env.DB.prepare(
    `INSERT INTO webhook_deliveries (id, webhook_id, event, payload, status, attempts, last_attempt_at, created_at)
     VALUES (?, ?, 'storage.uploaded', '{"userId":"gh:2"}', 200, 1, ?, ?)`,
  ).bind(id, webhookId, createdAt, createdAt).run();
  const remaining = async () => (await env.DB.prepare('SELECT id FROM webhook_deliveries ORDER BY id').all<{ id: string }>()).results.map((r) => r.id);

  it('deletes rows past 7 days and keeps rows just inside it', async () => {
    const nowS = Math.floor(Date.now() / 1000);
    const week = 7 * 86_400;
    await addHook('hook-live');
    await addDelivery('a-past', 'hook-live', nowS - week - 60);
    await addDelivery('b-past-far', 'hook-live', nowS - 30 * 86_400);
    await addDelivery('c-inside', 'hook-live', nowS - week + 60);
    await addDelivery('d-recent', 'hook-live', nowS - 5);

    const body = await (await prune()).json() as { webhookDeliveryRetentionDays: number; ledgerRowsDeleted: Record<string, number>; ledgerErrors: Record<string, string> };
    expect(body.webhookDeliveryRetentionDays).toBe(7);
    expect(body.ledgerRowsDeleted).toMatchObject({ webhook_deliveries: 2, webhook_deliveries_orphaned: 0 });
    expect(body.ledgerErrors).toEqual({});
    expect(await remaining()).toEqual(['c-inside', 'd-recent']);
  });

  it("deletes a deleted webhook's rows, however recent, and keeps live webhooks' rows", async () => {
    const nowS = Math.floor(Date.now() / 1000);
    await addHook('hook-live');
    await addDelivery('live-1', 'hook-live', nowS - 60);
    await addDelivery('gone-1', 'hook-gone', nowS - 60);
    await addDelivery('gone-2', 'hook-gone', nowS - 5);

    const body = await (await prune()).json() as { ledgerRowsDeleted: Record<string, number> };
    expect(body.ledgerRowsDeleted).toMatchObject({ webhook_deliveries: 0, webhook_deliveries_orphaned: 2 });
    expect(await remaining()).toEqual(['live-1']);

    // Idempotent: nothing left to delete.
    const again = await (await prune()).json() as { ledgerRowsDeleted: Record<string, number> };
    expect(again.ledgerRowsDeleted).toMatchObject({ webhook_deliveries: 0, webhook_deliveries_orphaned: 0 });
  });
});

// #27: counters are read only for today / the current window. Past-retention
// rows go; today's, yesterday's and every live window keep their counts.
describe('rate-limit counter retention against real D1', () => {
  it('deletes counters older than 2 days and keeps live windows with their counts', async () => {
    const nowMs = Date.now();
    const day = (daysAgo: number) => new Date(nowMs - daysAgo * 86_400_000).toISOString().slice(0, 10);
    for (const [d, n] of [[0, 7], [1, 5], [3, 9], [10, 1]] as const) {
      await env.DB.prepare('INSERT INTO app_proxy_usage (app_id, day, count) VALUES (?, ?, ?)').bind('demo', day(d), n).run();
      await env.DB.prepare('INSERT INTO app_proxy_usage_user (app_id, user_id, day, count) VALUES (?, ?, ?, ?)').bind('demo', 'gh:1', day(d), n).run();
      await env.DB.prepare('INSERT INTO ai_daily_budget (user_id, date, units_used) VALUES (?, ?, ?)').bind('gh:1', day(d), n).run();
    }
    const windows: [string, number, number][] = [
      ['ip:live', nowMs - 30_000, 4], // inside its 60 s / 1 h window
      ['user:gh:1:d', nowMs - 20 * 3_600_000, 3], // inside the 24 h window
      ['ip:gone', nowMs - 3 * 86_400_000, 8],
    ];
    for (const [key, start, n] of windows) {
      await env.DB.prepare('INSERT INTO license_validate_attempts (key, window_start, count) VALUES (?, ?, ?)').bind(key, start, n).run();
      await env.DB.prepare('INSERT INTO provision_attempts (key, window_start, count) VALUES (?, ?, ?)').bind(key, start, n).run();
    }

    const res = await prune();
    expect(res.status).toBe(200);
    const body = await res.json() as { ledgerRowsDeleted: Record<string, number>; ledgerErrors: Record<string, string>; ledgerBacklog: boolean };
    expect(body.ledgerRowsDeleted).toMatchObject({
      app_proxy_usage: 2, app_proxy_usage_user: 2, ai_daily_budget: 2, license_validate_attempts: 1, provision_attempts: 1,
    });
    expect(body.ledgerErrors).toEqual({});
    expect(body.ledgerBacklog).toBe(false);

    // Today's and yesterday's counts are untouched, so the limiters still see them.
    const today = await env.DB.prepare('SELECT count FROM app_proxy_usage_user WHERE app_id = ? AND user_id = ? AND day = ?').bind('demo', 'gh:1', day(0)).first<{ count: number }>();
    expect(today?.count).toBe(7);
    const budget = await env.DB.prepare('SELECT date, units_used FROM ai_daily_budget ORDER BY date DESC').all<{ date: string; units_used: number }>();
    expect(budget.results).toEqual([{ date: day(0), units_used: 7 }, { date: day(1), units_used: 5 }]);
    for (const t of ['license_validate_attempts', 'provision_attempts']) {
      const rows = await env.DB.prepare(`SELECT key, count FROM ${t} ORDER BY key`).all<{ key: string; count: number }>();
      expect(rows.results).toEqual([{ key: 'ip:live', count: 4 }, { key: 'user:gh:1:d', count: 3 }]);
    }
  });
});

// #27: scheduled-action run history keeps 30 days. A claimed run is never
// deleted (the live-claim overlap guard), and the breaker state is separate.
describe('scheduled-action run retention against real D1', () => {
  const addRun = (runId: string, dueAt: number, status: string) => env.DB.prepare(
    `INSERT INTO scheduled_action_runs (run_id, app_id, action_name, source, due_at, claimed_at, finished_at, status)
     VALUES (?, 'demo', ?, 'code', ?, ?, ?, ?)`,
  ).bind(runId, `act-${runId}`, dueAt, dueAt, status === 'succeeded' || status === 'failed' ? dueAt + 1000 : null, status).run();
  const remaining = async () => (await env.DB.prepare('SELECT run_id FROM scheduled_action_runs ORDER BY run_id').all<{ run_id: string }>()).results.map((r) => r.run_id);

  it('deletes runs due past 30 days, keeps runs just inside it and any claimed run', async () => {
    const nowMs = Date.now();
    const month = 30 * 86_400_000;
    await addRun('a-past-succeeded', nowMs - month - 60_000, 'succeeded');
    await addRun('b-old-failed', nowMs - 45 * 86_400_000, 'failed');
    await addRun('c-old-stranded-due', nowMs - 45 * 86_400_000, 'due');
    await addRun('d-old-claimed', nowMs - 45 * 86_400_000, 'claimed');
    await addRun('e-inside', nowMs - month + 60_000, 'succeeded');
    await addRun('f-recent', nowMs - 5 * 60_000, 'failed');
    await env.DB.prepare(
      "INSERT INTO scheduled_action_state (app_id, action_name, source, consecutive_failures, schedule_disabled_at) VALUES ('demo', 'act-b-old-failed', 'code', 3, NULL)",
    ).run();

    const body = await (await prune()).json() as { scheduledRunRetentionDays: number; ledgerRowsDeleted: Record<string, number>; ledgerErrors: Record<string, string> };
    expect(body.scheduledRunRetentionDays).toBe(30);
    expect(body.ledgerRowsDeleted).toMatchObject({ scheduled_action_runs: 3 });
    expect(body.ledgerErrors).toEqual({});
    expect(await remaining()).toEqual(['d-old-claimed', 'e-inside', 'f-recent']);

    // The failure breaker is untouched by pruning its runs.
    const state = await env.DB.prepare("SELECT consecutive_failures FROM scheduled_action_state WHERE app_id = 'demo'").first<{ consecutive_failures: number }>();
    expect(state?.consecutive_failures).toBe(3);

    // Idempotent.
    const again = await (await prune()).json() as { ledgerRowsDeleted: Record<string, number> };
    expect(again.ledgerRowsDeleted).toMatchObject({ scheduled_action_runs: 0 });
  });
});

// #730: revoked calendar grants go at the next prune and connection requests a day
// after they expire. Deleting an active grant would disconnect an app.
describe('Google connector retention against real D1', () => {
  const USER = 'gh:730';
  const HOUR = 3_600_000;
  const ACTIVE = '00000000-0000-4000-8000-000000000001';
  const clear = async () => {
    for (const t of ['google_calendar_context_grants', 'google_calendar_context_oauth_states', 'google_calendar_context_accounts', 'google_calendar_grants', 'google_calendar_oauth_states', 'google_calendar_app_authorizations', 'google_calendar_accounts', 'app_connectors']) await env.DB.prepare(`DELETE FROM ${t}`).run();
  };
  const addGrant = (id: string, createdAt: number, revokedAt: number | null) => env.DB.prepare(
    "INSERT INTO google_calendar_grants (id, app_id, user_id, account_version, calendar_id, calendar_name, created_at, revoked_at) VALUES (?, 'prune-cal', ?, 1, 'team@example.test', 'Team', ?, ?)",
  ).bind(id, USER, createdAt, revokedAt).run();
  const addRequest = (id: string, expiresAt: number, consumedAt: number | null = null) => env.DB.prepare(
    "INSERT INTO google_calendar_oauth_states (state_hash, app_id, user_id, account_version, callback_url, return_to, expires_at, consumed_at) VALUES (?, 'prune-cal', ?, 1, 'https://prune-cal.proappstore.online/cb', 'https://prune-cal.proappstore.online/', ?, ?)",
  ).bind(id, USER, expiresAt, consumedAt).run();
  const grants = async () => (await env.DB.prepare('SELECT id FROM google_calendar_grants ORDER BY id').all<{ id: string }>()).results.map((r) => r.id);
  const requests = async () => (await env.DB.prepare('SELECT state_hash FROM google_calendar_oauth_states ORDER BY state_hash').all<{ state_hash: string }>()).results.map((r) => r.state_hash);

  beforeEach(async () => {
    await clear();
    await seedUser(USER);
    await seedApp('prune-cal', USER);
    await env.DB.prepare("INSERT INTO google_calendar_accounts (user_id, version, status, google_subject, email, updated_at) VALUES (?, 1, 'connected', '730', 'person@example.test', 1)").bind(USER).run();
    await env.DB.prepare("INSERT INTO app_connectors (app_id, name, kind, modes, events, capabilities_json, created_at) VALUES ('prune-cal', 'calendar', 'google_calendar', '[\"oauth\"]', '[]', '[\"calendar.read\"]', 1)").run();
    await env.DB.prepare("INSERT INTO google_calendar_app_authorizations (app_id, user_id, account_version) VALUES ('prune-cal', ?, 1)").bind(USER).run();
  });
  afterEach(clear);

  it('deletes revoked grants and keeps an active one usable, however old', async () => {
    const now = Date.now();
    await addGrant(ACTIVE, now - 400 * 24 * HOUR, null);
    await addGrant('revoked-now', now - 2 * HOUR, now);
    await addGrant('revoked-long-ago', now - 400 * 24 * HOUR, now - 300 * 24 * HOUR);

    const body = await (await prune()).json() as { ledgerRowsDeleted: Record<string, number>; ledgerErrors: Record<string, string> };
    expect(body.ledgerErrors).toEqual({});
    expect(body.ledgerRowsDeleted).toMatchObject({ google_calendar_grants: 2, google_calendar_oauth_states: 0 });
    expect(await grants()).toEqual([ACTIVE]);
    expect(await activeGrant(env as unknown as Env, 'prune-cal', ACTIVE)).toMatchObject({ id: ACTIVE, calendar_id: 'team@example.test' });

    const again = await (await prune()).json() as { ledgerRowsDeleted: Record<string, number> };
    expect(again.ledgerRowsDeleted).toMatchObject({ google_calendar_grants: 0 });
    expect(await grants()).toEqual([ACTIVE]);
  });

  it('keeps old active context grants usable, deletes revoked ones and expires booking-email requests after a day', async () => {
    const now=Date.now(),context='brand:retention',active='00000000-0000-4000-8000-000000000002';
    await env.DB.prepare("INSERT INTO google_calendar_context_accounts (app_id,user_id,context_key,version,status,google_subject,email,updated_at,authorization_version,capabilities_json) VALUES ('prune-cal',?, ?,1,'connected','733','booking@example.test',1,1,'[\"calendar.read\"]')").bind(USER,context).run();
    const grant=(id:string,revoked:number|null)=>env.DB.prepare("INSERT INTO google_calendar_context_grants (id,app_id,user_id,context_key,account_version,authorization_version,calendar_id,calendar_name,created_at,revoked_at) VALUES (?,'prune-cal',?,?,1,1,'team@example.test','Team',?,?)").bind(id,USER,context,now-400*24*HOUR,revoked).run();
    await grant(active,null);await grant('revoked-context',now);
    const request=(id:string,expires:number,consumed:number|null=null)=>env.DB.prepare("INSERT INTO google_calendar_context_oauth_states (state_hash,app_id,user_id,context_key,email_hint,account_version,callback_url,return_to,expires_at,consumed_at,capabilities_json,contract_hash) VALUES (?,'prune-cal',?,?,'booking@example.test',1,'https://prune-cal.proappstore.online/cb','https://prune-cal.proappstore.online/',?,?,'[\"calendar.read\"]','legacy')").bind(id,USER,context,expires,consumed).run();
    await request('pending-context',now+600000);await request('recent-context',now-1000);await request('expired-context',now-24*HOUR-60000);await request('used-old-context',now-60*24*HOUR,now-60*24*HOUR-60000);
    const body=await(await prune()).json() as {ledgerRowsDeleted:Record<string,number>;ledgerErrors:Record<string,string>};
    expect(body.ledgerErrors).toEqual({});expect(body.ledgerRowsDeleted).toMatchObject({google_calendar_context_grants:1,google_calendar_context_oauth_states:2});
    expect((await env.DB.prepare('SELECT id FROM google_calendar_context_grants').all<{id:string}>()).results).toEqual([{id:active}]);
    expect(await activeGrant(env as unknown as Env,'prune-cal',active,'calendar.read',context)).toMatchObject({id:active,context_key:context,calendar_id:'team@example.test'});
    expect((await env.DB.prepare('SELECT state_hash,email_hint FROM google_calendar_context_oauth_states ORDER BY state_hash').all<{state_hash:string;email_hint:string}>()).results).toEqual([{state_hash:'pending-context',email_hint:'booking@example.test'},{state_hash:'recent-context',email_hint:'booking@example.test'}]);
    const again=await(await prune()).json() as {ledgerRowsDeleted:Record<string,number>};expect(again.ledgerRowsDeleted).toMatchObject({google_calendar_context_grants:0,google_calendar_context_oauth_states:0});
  });

  it('deletes requests expired for over a day and keeps newer and pending ones', async () => {
    const now = Date.now();
    await addRequest('a-pending', now + 10 * 60_000);
    await addRequest('b-just-expired', now - 1000);
    await addRequest('c-expired-under-a-day', now - 24 * HOUR + 60_000);
    await addRequest('d-used-under-a-day', now - 23 * HOUR, now - 23 * HOUR - 60_000);
    await addRequest('e-expired-over-a-day', now - 24 * HOUR - 60_000);
    await addRequest('f-used-long-ago', now - 60 * 24 * HOUR, now - 60 * 24 * HOUR - 60_000);

    const body = await (await prune()).json() as { ledgerRowsDeleted: Record<string, number>; ledgerErrors: Record<string, string> };
    expect(body.ledgerErrors).toEqual({});
    expect(body.ledgerRowsDeleted).toMatchObject({ google_calendar_grants: 0, google_calendar_oauth_states: 2 });
    expect(await requests()).toEqual(['a-pending', 'b-just-expired', 'c-expired-under-a-day', 'd-used-under-a-day']);
  });
});
