import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sqliteD1 } from '../sqlite-d1.js';
import { makeEnv, testToken } from '../test-helpers.js';
import type { Env } from '../types.js';
import { workerGoogleCalendar } from './google-calendar-worker.js';
import { GOOGLE_CALENDAR_SCOPES, googleJson, hashState, resourceReceipt, verifyResourceReceipt } from './google-calendar-common.js';
import { googleCalendarRoutes } from '../routes/google-calendar.js';
import { deleteAppAccountRoutes } from '../routes/delete-app-account.js';
import { Hono } from 'hono';
import { replaceAppTools } from '../routes/tools.js';
import { credentialContext, mintSession } from '@proappstore/build-core';

const KEK = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=';
const USER = 'gh:1', OTHER = 'gh:2';
const now = Date.parse('2026-11-04T12:00:00Z');
let db: ReturnType<typeof sqliteD1>, env: Env, requests: URL[];
let fetcher: ReturnType<typeof vi.fn>;
const actor = (id = USER) => ({ id, roles: ['user'] });
const call = (input: Record<string, unknown>, app = 'hiring', caller: ReturnType<typeof actor> | null = actor()) => workerGoogleCalendar(env, app, 'calendar', input, caller);
const meeting = () => ({ id: 'event1', status: 'confirmed', start: { dateTime: new Date(now - 7_200_000).toISOString() }, end: { dateTime: new Date(now - 3_600_000).toISOString() }, hangoutLink: 'https://meet.google.com/abc-defg-hij' });
async function provider(raw: URL | string, init: RequestInit = {}) {
  const url = new URL(raw); requests.push(url);
  if (url.pathname === '/revoke') return Response.json({});
  if (url.hostname === 'oauth2.googleapis.com') return Response.json({ access_token: 'private-access', refresh_token: 'private-refresh', expires_in: 3600, scope: GOOGLE_CALENDAR_SCOPES.join(' ') });
  if (url.pathname.endsWith('/userinfo')) return Response.json({ sub: '123456', email: 'organizer@example.test', email_verified: true });
  expect(new Headers(init.headers).get('Authorization')).toBe('Bearer private-access');
  if (url.pathname.endsWith('/calendarList')) return Response.json({ items: [{ id: 'team@example.test', summary: 'Recruiting', primary: true, accessRole: 'owner' }] });
  if (url.pathname.includes('/calendarList/')) return Response.json({ id: decodeURIComponent(url.pathname.split('/').at(-1)!), summary: 'Recruiting', accessRole: 'owner' });
  if (url.pathname.endsWith('/events/event1')) return Response.json(meeting());
  if (url.pathname.endsWith('/events')) return Response.json({ items: [meeting()] });
  if (url.pathname.endsWith('/conferenceRecords')) return Response.json({ conferenceRecords: [{ name: 'conferenceRecords/record1', startTime: meeting().start.dateTime, endTime: meeting().end.dateTime }] });
  if (url.pathname.endsWith('/participants')) return Response.json({ participants: [{ name: 'conferenceRecords/record1/participants/person1', signedinUser: { user: 'users/123456', displayName: 'Private name' } }, { name: 'conferenceRecords/record1/participants/anon', anonymousUser: { displayName: 'Private guest' } }] });
  if (url.pathname.endsWith('/participantSessions')) return Response.json({ participantSessions: [{ name: 'conferenceRecords/record1/participants/person1/participantSessions/session1', startTime: meeting().start.dateTime, endTime: meeting().end.dateTime }] });
  throw new Error(`Unexpected test request ${url.pathname}`);
}
const consentRouter = new Hono<{ Bindings: Env }>().route('/v1', googleCalendarRoutes);
const API = 'https://api.proappstore.online';
const disclosure = { purpose: 'Show selected meeting records in this app.', audience: 'Authorized organization members can see meeting records.', retention: 'The app operator describes retained records in its privacy notice.', privacy_path: '/privacy', deletion_path: '/settings/data' };
async function approve(state: string, capabilities = ['calendar.read', 'meet.read'], userId = USER) {
  const token = await mintSession({ uid: userId, roles: ['user'], auth_time: Math.floor(Date.now() / 1000), auth_method: 'github', cred: credentialContext('first_party_session') }, env.SESSION_SIGNING_KEY);
  const session = await consentRouter.request(`${API}/v1/connectors/google-calendar/session?state=${state}`, { method: 'POST', headers: { Origin: API, Authorization: `Bearer ${token}` } }, env);
  expect(session.status).toBe(200);
  const cookie = session.headers.get('Set-Cookie')!.split(';')[0]!;
  const page = await consentRouter.request(`${API}/v1/connectors/google-calendar/consent?state=${state}`, { headers: { Cookie: cookie } }, env);
  const content = await page.text();
  expect(page.status, content).toBe(200);
  expect(content).toContain('name="csrf"');
  const contextState=db.sql.prepare('SELECT email_hint FROM google_calendar_context_oauth_states WHERE state_hash=?').get(await hashState(state));
  if(contextState) { expect(content).toContain('Separate booking account'); expect(content).toContain(contextState.email_hint); expect(content).not.toContain('Disconnect shared Google account'); }
  const csrf = content.match(/name="csrf" value="([^"]+)"/)![1]!;
  const body = new FormData(); body.set('csrf', csrf); body.set('decision', 'allow');
  for (const capability of capabilities) body.append('capability', capability);
  const response = await consentRouter.request(`${API}/v1/connectors/google-calendar/consent?state=${state}`, { method: 'POST', headers: { Origin: API, Cookie: cookie }, body }, env);
  expect(response.status).toBe(302);
  return { cookie, url: new URL(response.headers.get('Location')!) };
}
async function approvedStart(input: Record<string, unknown>) {
  const result = await call(input);
  if (typeof result.authorization_url !== 'string') return { ...result, cookie: '', google_url: new URL(API) };
  const accepted = await approve(new URL(result.authorization_url).searchParams.get('state')!);
  return { ...result, cookie: accepted.cookie, google_url: accepted.url };
}
async function connect() {
  const start = await approvedStart({ operation: 'start', callback_path: '/recruiter/google-calendar/callback', return_to: '/recruiter/settings' });
  const url = start.google_url, state = url.searchParams.get('state')!;
  const result = await call({ operation: 'complete', state, code: 'one-use-code' });
  expect(result).toEqual({ return_to: '/recruiter/settings', email: 'organizer@example.test' });
  return { state, url };
}
async function grant() {
  await connect();
  const result = await call({ operation: 'grant', calendar_id: 'team@example.test' });
  expect(result.grant_id).toBeTypeOf('string');
  return result.grant_id as string;
}
async function deleteAppAccount(appId = 'hiring', userId = USER) {
  const router = new Hono<{ Bindings: Env }>().route('/v1', deleteAppAccountRoutes);
  const response = await router.request(`/v1/apps/${appId}/users/${encodeURIComponent(userId)}/account`, {
    method: 'DELETE', headers: { Authorization: `Bearer ${await testToken(userId)}` },
  }, { ...env, STORAGE: { list: async () => ({ objects: [], truncated: false }) } } as unknown as Env);
  expect(response.status).toBe(200);
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now);
  db = sqliteD1();
  db.sql.exec(`PRAGMA foreign_keys = ON;
    INSERT INTO users (id, provider, provider_id, login, created_at, last_login_at) VALUES ('gh:1','github','1','owner',0,0),('gh:2','github','2','other',0,0);
    INSERT INTO apps (id,creator_id,created_at) VALUES ('hiring','gh:1',0),('other','gh:2',0);
    INSERT INTO app_connectors (app_id,name,kind,modes,events,created_at) VALUES ('hiring','calendar','google_calendar','["oauth"]','[]',0),('other','calendar','google_calendar','["oauth"]','[]',0);`);
  env = makeEnv({ DB: db, APP_SECRET_KEK: KEK, GOOGLE_CLIENT_ID: 'platform-google-id', GOOGLE_CLIENT_SECRET: 'platform-google-secret' }) as Env;
  for (const appId of ['hiring', 'other']) db.sql.prepare('UPDATE app_connectors SET capabilities_json = ?, disclosure_json = ? WHERE app_id = ?').run(JSON.stringify(['calendar.read', 'meet.read']), JSON.stringify(disclosure), appId);
  requests = []; fetcher = vi.fn(provider); vi.stubGlobal('fetch', fetcher);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('PAS Google Calendar connection and grants', () => {
  it.each(['publisher', 'disclosure'])('does not insert stale consent if the %s changes while starting', async change => {
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation(query => {
      if (query.startsWith('INSERT INTO google_calendar_oauth_states')) {
        db.sql.exec(change === 'publisher'
          ? "UPDATE apps SET creator_id='gh:2' WHERE id='hiring'"
          : "UPDATE app_connectors SET contract_hash='changed' WHERE app_id='hiring'");
      }
      return prepare(query);
    });
    expect(await call({ operation: 'start', callback_path: '/callback', return_to: '/' })).toMatchObject({ error: 'connection_changed' });
    expect(db.sql.prepare('SELECT COUNT(*) AS n FROM google_calendar_oauth_states').get()!.n).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('completes both apps when their first consent flows start before either Google connection exists', async () => {
    const first = await approvedStart({ operation: 'start', callback_path: '/callback', return_to: '/' });
    const second = await call({ operation: 'start', callback_path: '/callback', return_to: '/' }, 'other');
    const stateB = new URL(second.authorization_url as string).searchParams.get('state')!;
    await approve(stateB);
    expect(await call({ operation: 'complete', state: first.google_url.searchParams.get('state'), code: 'first' })).toHaveProperty('email');
    expect(await call({ operation: 'complete', state: stateB, code: 'second' }, 'other')).toHaveProperty('email');
    expect(await call({ operation: 'status' })).toMatchObject({ connected: true, version: 1 });
    expect(await call({ operation: 'status' }, 'other')).toMatchObject({ connected: true, version: 1 });
  });
  it('retries only persistence when another first connection wins the shared credential CAS', async () => {
    const first = await approvedStart({ operation: 'start', callback_path: '/callback', return_to: '/' });
    const second = await call({ operation: 'start', callback_path: '/callback', return_to: '/' }, 'other');
    const stateB = new URL(second.authorization_url as string).searchParams.get('state')!;
    await approve(stateB);
    const batch = db.batch.bind(db);
    vi.spyOn(db, 'batch').mockImplementationOnce(async statements => {
      expect(await call({ operation: 'complete', state: stateB, code: 'second' }, 'other')).toHaveProperty('email');
      return batch(statements);
    });
    expect(await call({ operation: 'complete', state: first.google_url.searchParams.get('state'), code: 'first' })).toHaveProperty('email');
    expect(requests.filter(url => url.hostname === 'oauth2.googleapis.com')).toHaveLength(2);
    expect(await call({ operation: 'status' }, 'other')).toMatchObject({ connected: true, version: 1, authorization_version: 1 });
    expect(db.sql.prepare('SELECT version,credential_revision FROM google_calendar_accounts').get()).toEqual({ version: 1, credential_revision: 2 });
  });
  it('does not mix an old authorization with account metadata changed between status queries', async () => {
    await connect();
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation(query => {
      if (query === 'SELECT * FROM google_calendar_accounts WHERE user_id = ?') db.sql.exec("UPDATE google_calendar_accounts SET version=version+1,status='disconnected',email=NULL");
      return prepare(query);
    });
    expect(await call({ operation: 'status' })).toMatchObject({ connected: true, email: 'organizer@example.test', version: 1 });
  });
  it('retries consent after a concurrent refresh without exchanging the one-use code twice', async () => {
    const first = await connectApp('hiring');
    vi.setSystemTime(now + 3_600_001);
    const second = await call({ operation: 'start', callback_path: '/callback', return_to: '/' }, 'other');
    const state = new URL(second.authorization_url as string).searchParams.get('state')!;
    await approve(state);
    const batch = db.batch.bind(db);
    vi.spyOn(db, 'batch').mockImplementationOnce(async statements => {
      expect(await call({ operation: 'events', grant_id: first.grant_id })).toHaveProperty('items');
      return batch(statements);
    });
    expect(await call({ operation: 'complete', state, code: 'second' }, 'other')).toHaveProperty('email');
    const exchanges = fetcher.mock.calls.filter(([url, init]) => new URL(url).hostname === 'oauth2.googleapis.com' && (init.body as URLSearchParams).get('grant_type') === 'authorization_code');
    expect(exchanges).toHaveLength(2); // One initial connection, one new consent.
    expect(db.sql.prepare('SELECT credential_revision FROM google_calendar_accounts').get()!.credential_revision).toBe(3);
    expect(await call({ operation: 'events', grant_id: first.grant_id })).toHaveProperty('items');
  });
  it('a losing same-app callback cannot replace the winner or delete its new grant', async () => {
    await connect();
    const first = await approvedStart({ operation: 'start', callback_path: '/callback', return_to: '/' });
    const second = await approvedStart({ operation: 'start', callback_path: '/callback', return_to: '/' });
    let winnerGrant: unknown;
    const batch = db.batch.bind(db);
    vi.spyOn(db, 'batch').mockImplementationOnce(async statements => {
      expect(await call({ operation: 'complete', state: second.google_url.searchParams.get('state'), code: 'winner' })).toHaveProperty('email');
      winnerGrant = (await call({ operation: 'grant', calendar_id: 'team@example.test' })).grant_id;
      return batch(statements);
    });
    expect(await call({ operation: 'complete', state: first.google_url.searchParams.get('state'), code: 'loser' })).toMatchObject({ error: 'connection_changed' });
    expect(await call({ operation: 'grant_status', grant_id: winnerGrant })).toHaveProperty('grant_id');
    expect(await call({ operation: 'status' })).toMatchObject({ authorization_version: 2 });
  });
  it('global disconnect during a consent CAS retry cannot restore credentials or app access', async () => {
    await connect();
    const start = await approvedStart({ operation: 'start', callback_path: '/callback', return_to: '/' });
    const batch = db.batch.bind(db);
    vi.spyOn(db, 'batch').mockImplementationOnce(async statements => {
      expect(await call({ operation: 'disconnect_account', expected_version: 1 })).toEqual({ disconnected: true, provider_revoked: true });
      return batch(statements);
    });
    expect(await call({ operation: 'complete', state: start.google_url.searchParams.get('state'), code: 'code' })).toMatchObject({ error: 'connection_changed' });
    expect(await call({ operation: 'status' })).toMatchObject({ connected: false });
    expect(db.sql.prepare('SELECT status,credential_ct FROM google_calendar_accounts').get()).toEqual({ status: 'disconnected', credential_ct: null });
  });
  it('keeps parallel app consent cookies independent through both provider callbacks', async () => {
    await connect();
    const first = await call({ operation: 'start', callback_path: '/callback', return_to: '/' });
    const second = await call({ operation: 'start', callback_path: '/callback', return_to: '/' }, 'other');
    const stateA = new URL(first.authorization_url as string).searchParams.get('state')!;
    const stateB = new URL(second.authorization_url as string).searchParams.get('state')!;
    const a = await approve(stateA), b = await approve(stateB);
    expect(a.cookie.split('=')[0]).not.toBe(b.cookie.split('=')[0]);
    const callback = (state: string, cookie: string) => consentRouter.request(`${API}/v1/connectors/google-calendar/callback?${new URLSearchParams({ state, code: 'code' })}`, { headers: { Cookie: cookie } }, env);
    const responseA = await callback(stateA, `${a.cookie}; ${b.cookie}`);
    expect(responseA.status).toBe(302);
    expect(responseA.headers.get('Set-Cookie')).toContain(a.cookie.split('=')[0]);
    expect(responseA.headers.get('Set-Cookie')).not.toContain(b.cookie.split('=')[0]);
    expect(await call({ operation: 'complete', state: stateA, code: 'code' })).toHaveProperty('email');
    expect((await callback(stateB, b.cookie)).status).toBe(302);
    expect(await call({ operation: 'complete', state: stateB, code: 'code' }, 'other')).toHaveProperty('email');
  });
  it('uses platform configuration, PKCE and authenticated completion; credentials stay encrypted', async () => {
    expect(await call({ operation: 'status' })).toMatchObject({ configured: true, connected: false });
    const { state, url } = await connect();
    expect(url.searchParams.get('redirect_uri')).toBe('https://api.proappstore.online/v1/connectors/google-calendar/callback');
    const exchange = fetcher.mock.calls.find(([raw]) => new URL(raw).hostname === 'oauth2.googleapis.com')![1]!;
    const form = exchange.body as URLSearchParams;
    expect(url.searchParams.get('code_challenge')).toBe(await hashState(form.get('code_verifier')!));
    const row = db.sql.prepare('SELECT * FROM google_calendar_accounts').get()!;
    expect(JSON.stringify(row)).not.toContain('private-refresh');
    expect(JSON.stringify(row)).not.toContain('private-access');
    expect(await call({ operation: 'complete', state, code: 'again' })).toMatchObject({ error: 'expired_or_used_callback' });
    expect(await call({ operation: 'status' })).toMatchObject({ connected: true, email: 'organizer@example.test' });
  });
  it('requires a declared connector and a user for account operations; wrong users cannot consume state', async () => {
    expect(await workerGoogleCalendar(env, 'hiring', 'missing', { operation: 'status' }, actor())).toMatchObject({ error: 'connector_not_declared' });
    expect(await call({ operation: 'start' }, 'hiring', null)).toMatchObject({ error: 'user_required' });
    const start = await approvedStart({ operation: 'start', callback_path: '/callback', return_to: '/settings' });
    const state = new URL(start.authorization_url as string).searchParams.get('state');
    expect(await call({ operation: 'complete', state, code: 'code' }, 'hiring', actor(OTHER))).toMatchObject({ error: 'forbidden' });
    expect(await call({ operation: 'complete', state, code: 'code' }, 'other')).toMatchObject({ error: 'forbidden' });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await call({ operation: 'complete', state, code: 'code' })).toHaveProperty('email');
  });
  it('rejects redirects outside the initiating app and expired state', async () => {
    for (const path of ['https://evil.test/callback', '//evil.test', '/.pas/auth/callback', '/\\evil.test']) expect(await call({ operation: 'start', callback_path: path, return_to: '/' })).toHaveProperty('error');
    const start = await approvedStart({ operation: 'start', callback_path: '/callback', return_to: '/' });
    const state = new URL(start.authorization_url as string).searchParams.get('state');
    vi.setSystemTime(now + 600_001);
    expect(await call({ operation: 'complete', state, code: 'code' })).toMatchObject({ error: 'expired_or_used_callback' });
  });
  it('refuses missing configuration and partial Google consent', async () => {
    env.GOOGLE_CLIENT_SECRET = undefined;
    expect(await call({ operation: 'start' })).toMatchObject({ error: 'google_not_configured' });
    env.GOOGLE_CLIENT_SECRET = 'configured';
    const start = await approvedStart({ operation: 'start', callback_path: '/callback', return_to: '/' });
    const state = new URL(start.authorization_url as string).searchParams.get('state');
    fetcher.mockResolvedValueOnce(Response.json({ access_token: 'private-access', refresh_token: 'private-refresh', scope: 'openid email' }));
    expect(await call({ operation: 'complete', state, code: 'code' })).toMatchObject({ error: 'missing_google_permissions' });
    expect(await call({ operation: 'status' })).toMatchObject({ connected: false });
  });
  it('never connects an unverified Google identity', async () => {
    const start = await approvedStart({ operation: 'start', callback_path: '/callback', return_to: '/' });
    const state = new URL(start.authorization_url as string).searchParams.get('state');
    fetcher.mockImplementation(async (url, init) => new URL(url).pathname.endsWith('/userinfo') ? Response.json({ sub: '123456', email: 'organizer@example.test', email_verified: false }) : provider(url, init));
    expect(await call({ operation: 'complete', state, code: 'code' })).toMatchObject({ error: 'google_identity_unverified' });
  });
  it('requires app-specific OAuth before granting an exact calendar; no token leaves PAS', async () => {
    await connect();
    expect(await call({ operation: 'calendars' })).toMatchObject({ calendars: [{ id: 'team@example.test' }] });
    expect(await call({ operation: 'status' }, 'other')).toMatchObject({ connected: false, email: null });
    fetcher.mockClear();
    for (const operation of ['calendars', 'grant', 'disconnect_account']) expect(await call({ operation, calendar_id: 'team@example.test', expected_version: 1 }, 'other')).toMatchObject({ error: 'reconnect_required' });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await call({ operation: 'grant', calendar_id: 'primary' })).toMatchObject({ error: 'exact_calendar_required' });
    const created = await call({ operation: 'grant', calendar_id: 'team@example.test' });
    expect(await call({ operation: 'events', grant_id: created.grant_id }, 'other')).toMatchObject({ error: 'reconnect_required' });
    const events = await call({ operation: 'events', grant_id: created.grant_id }, 'hiring', null);
    expect(events.items).toHaveLength(1);
    expect(JSON.stringify([created, events])).not.toMatch(/private-access|private-refresh/);
    expect(requests.filter(url => url.pathname.endsWith('/events'))[0].pathname).toContain('team%40example.test');
  });
  it('checks real Google calendar access before granting', async () => {
    await connect();
    fetcher.mockResolvedValueOnce(new Response('private provider body', { status: 403 }));
    expect(await call({ operation: 'grant', calendar_id: 'denied@example.test' })).toEqual({ error: 'google_forbidden', status: 502 });
    expect(db.sql.prepare('SELECT COUNT(*) AS n FROM google_calendar_grants').get()!.n).toBe(0);
  });
  it('revocation stops future reads and cannot revoke another app grant', async () => {
    const grant_id = await grant();
    expect(await call({ operation: 'revoke_grant', grant_id }, 'other')).toEqual({ revoked: false });
    expect(await call({ operation: 'revoke_grant', grant_id })).toEqual({ revoked: true });
    fetcher.mockClear();
    expect(await call({ operation: 'event', grant_id, event_id: 'event1' })).toMatchObject({ error: 'reconnect_required' });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('reconnecting does not silently move old grants to another Google account', async () => {
    const grant_id = await grant();
    await connect();
    expect(await call({ operation: 'grant_status', grant_id })).toMatchObject({ error: 'reconnect_required' });
  });
  it('disconnect wins a concurrent OAuth completion and erases the saved credential', async () => {
    const grant_id = await grant();
    const start = await approvedStart({ operation: 'start', callback_path: '/callback', return_to: '/' });
    const state = new URL(start.authorization_url as string).searchParams.get('state');
    expect(await call({ operation: 'disconnect_account', expected_version: 1 })).toEqual({ disconnected: true, provider_revoked: true });
    expect(await call({ operation: 'complete', state, code: 'code' })).toMatchObject({ error: 'expired_or_used_callback' });
    expect(await call({ operation: 'grant_status', grant_id })).toMatchObject({ error: 'reconnect_required' });
    expect(db.sql.prepare('SELECT credential_ct FROM google_calendar_accounts').get()!.credential_ct).toBeNull();
  });
  it('publisher transfer invalidates app grants and pending OAuth without deleting the user account', async () => {
    const grant_id = await grant();
    const start = await approvedStart({ operation: 'start', callback_path: '/callback', return_to: '/' });
    const state = new URL(start.authorization_url as string).searchParams.get('state');
    db.sql.exec("UPDATE apps SET creator_id = 'gh:2' WHERE id = 'hiring'");
    expect(await call({ operation: 'grant_status', grant_id })).toMatchObject({ error: 'reconnect_required' });
    expect(await call({ operation: 'complete', state, code: 'code' })).toMatchObject({ error: 'expired_or_used_callback' });
    expect(await call({ operation: 'status' })).toMatchObject({ connected: false });
    expect(db.sql.prepare('SELECT status FROM google_calendar_accounts').get()!.status).toBe('connected');
    expect(await call({ operation: 'grant', calendar_id: 'team@example.test' })).toMatchObject({ error: 'reconnect_required' });
  });
  it('disconnect during refresh cannot repersist a credential or read events', async () => {
    const grant_id = await grant();
    vi.setSystemTime(now + 3_600_001);
    fetcher.mockImplementation(async (url, init) => {
      if (new URL(url).pathname === '/token') {
        expect(await call({ operation: 'disconnect_account', expected_version: 1 })).toEqual({ disconnected: true, provider_revoked: true });
      }
      return provider(url, init);
    });
    expect(await call({ operation: 'events', grant_id })).toMatchObject({ error: 'reconnect_required' });
    expect(requests.some(url => url.pathname.endsWith('/events'))).toBe(false);
    expect(db.sql.prepare('SELECT credential_ct FROM google_calendar_accounts').get()!.credential_ct).toBeNull();
  });
  it('publisher transfer while selecting a calendar cannot create a replacement grant', async () => {
    await connect();
    fetcher.mockImplementation(async (url, init) => {
      if (new URL(url).pathname.includes('/calendarList/')) db.sql.exec("UPDATE apps SET creator_id = 'gh:2' WHERE id = 'hiring'");
      return provider(url, init);
    });
    expect(await call({ operation: 'grant', calendar_id: 'team@example.test' })).toMatchObject({ error: 'connection_changed' });
    expect(db.sql.prepare('SELECT COUNT(*) AS n FROM google_calendar_grants').get()!.n).toBe(0);
  });
  it('publisher transfer during the token exchange cannot authorize the new publisher', async () => {
    const start = await approvedStart({ operation: 'start', callback_path: '/callback', return_to: '/' });
    const state = new URL(start.authorization_url as string).searchParams.get('state');
    fetcher.mockImplementation(async (url, init) => {
      if (new URL(url).pathname.endsWith('/userinfo')) db.sql.exec("UPDATE apps SET creator_id = 'gh:2' WHERE id = 'hiring'");
      return provider(url, init);
    });
    expect(await call({ operation: 'complete', state, code: 'code' })).toMatchObject({ error: 'connection_changed' });
    expect(await call({ operation: 'status' })).toMatchObject({ connected: false });
    expect(await call({ operation: 'grant', calendar_id: 'team@example.test' })).toMatchObject({ error: 'reconnect_required' });
  });
  it('refreshes an expired access token internally and sanitizes provider errors', async () => {
    const grant_id = await grant();
    vi.setSystemTime(now + 3_600_001);
    expect(await call({ operation: 'events', grant_id })).toHaveProperty('items');
    expect(requests.filter(url => url.hostname === 'oauth2.googleapis.com')).toHaveLength(2);
    fetcher.mockResolvedValueOnce(new Response('secret provider diagnostic', { status: 429 }));
    expect(await call({ operation: 'event', grant_id, event_id: 'event1' })).toEqual({ error: 'google_rate_limited', status: 502 });
  });
  it('account deletion stops scheduled access and pending consent only for the deleted app/user', async () => {
    const grant_id = await grant();
    // Model a second app the user already authorized at this account version.
    db.sql.exec(`INSERT INTO google_calendar_app_authorizations (app_id,user_id,account_version) VALUES ('other','gh:1',1)`);
    const other = await call({ operation: 'grant', calendar_id: 'team@example.test' }, 'other');
    const start = await approvedStart({ operation: 'start', callback_path: '/callback', return_to: '/' });
    const state = new URL(start.authorization_url as string).searchParams.get('state');
    const credential = db.sql.prepare('SELECT * FROM google_calendar_accounts').get();
    await deleteAppAccount();
    fetcher.mockClear();
    expect(await call({ operation: 'events', grant_id }, 'hiring', null)).toMatchObject({ error: 'reconnect_required' });
    expect(await call({ operation: 'complete', state, code: 'late-code' })).toMatchObject({ error: 'expired_or_used_callback' });
    expect(await call({ operation: 'start', callback_path: '/callback', return_to: '/' })).toMatchObject({ error: 'app_account_deleted', status: 403 });
    expect(await call({ operation: 'status' })).toMatchObject({ connected: false, email: null });
    expect(fetcher).not.toHaveBeenCalled();
    expect(db.sql.prepare('SELECT * FROM google_calendar_accounts').get()).toEqual(credential);
    expect(await call({ operation: 'events', grant_id: other.grant_id }, 'other', null)).toHaveProperty('items');
    await deleteAppAccount();
  });
  it('account deletion during an OAuth exchange cannot replace the shared credential or reauthorize', async () => {
    await grant();
    const start = await approvedStart({ operation: 'start', callback_path: '/callback', return_to: '/' });
    const state = new URL(start.authorization_url as string).searchParams.get('state');
    const credential = db.sql.prepare('SELECT * FROM google_calendar_accounts').get();
    fetcher.mockImplementation(async (url, init) => {
      if (new URL(url).pathname.endsWith('/userinfo')) await deleteAppAccount();
      return provider(url, init);
    });
    expect(await call({ operation: 'complete', state, code: 'late-code' })).toMatchObject({ error: 'connection_changed' });
    expect(db.sql.prepare('SELECT * FROM google_calendar_accounts').get()).toEqual(credential);
    expect(db.sql.prepare("SELECT COUNT(*) AS n FROM google_calendar_app_authorizations WHERE app_id='hiring'").get()!.n).toBe(0);
  });
  it('deletion during token refresh prevents the next provider read', async () => {
    const grant_id = await grant();
    vi.setSystemTime(now + 3_600_001);
    fetcher.mockImplementation(async (url, init) => {
      if (new URL(url).hostname === 'oauth2.googleapis.com') await deleteAppAccount();
      return provider(url, init);
    });
    expect(await call({ operation: 'events', grant_id }, 'hiring', null)).toMatchObject({ error: 'reconnect_required' });
    expect(requests.some(url => url.pathname.endsWith('/events'))).toBe(false);
  });
  it('a concurrent account version change cannot authorize an exchange whose credential write lost', async () => {
    const start = await approvedStart({ operation: 'start', callback_path: '/callback', return_to: '/' });
    const state = new URL(start.authorization_url as string).searchParams.get('state');
    fetcher.mockImplementation(async (url, init) => {
      if (new URL(url).pathname.endsWith('/userinfo')) db.sql.exec('UPDATE google_calendar_accounts SET version = version + 1');
      return provider(url, init);
    });
    expect(await call({ operation: 'complete', state, code: 'code' })).toMatchObject({ error: 'connection_changed' });
    expect(db.sql.prepare('SELECT COUNT(*) AS n FROM google_calendar_app_authorizations').get()!.n).toBe(0);
  });
  it.each(['events', 'calendars'])('discards %s data if deletion wins during the provider read', async operation => {
    const grant_id = await grant();
    fetcher.mockImplementation(async (url, init) => {
      if (new URL(url).pathname.endsWith(operation === 'events' ? '/events' : '/calendarList')) await deleteAppAccount();
      return provider(url, init);
    });
    expect(await call({ operation, grant_id })).toMatchObject({ error: 'reconnect_required' });
  });
  it('refuses stale grants when an app-account deletion marker already exists', async () => {
    const grant_id = await grant();
    db.sql.prepare('INSERT INTO per_app_deleted_users (app_id,user_id,deleted_by,deleted_at) VALUES (?,?,?,?)').run('hiring', USER, USER, now);
    fetcher.mockClear();
    expect(await call({ operation: 'events', grant_id }, 'hiring', null)).toMatchObject({ error: 'reconnect_required' });
    expect(await call({ operation: 'calendars' })).toMatchObject({ error: 'reconnect_required' });
    expect(await call({ operation: 'status' })).toMatchObject({ connected: false });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('does not start a Meet read after deletion during the preceding event lookup', async () => {
    const grant_id = await grant();
    fetcher.mockImplementation(async (url, init) => {
      if (new URL(url).pathname.endsWith('/events/event1')) await deleteAppAccount();
      return provider(url, init);
    });
    expect(await call({ operation: 'conferences', grant_id, event_id: 'event1', meeting_code: 'abc-defg-hij', starts_at: now - 7_200_000, ends_at: now - 3_600_000 }, 'hiring', null)).toMatchObject({ error: 'reconnect_required' });
    expect(requests.some(url => url.hostname === 'meet.googleapis.com')).toBe(false);
  });
});

describe('Meet reads are restricted to an exact granted event', () => {
  it('requires a real event, matching timing/code, then signed parent receipts', async () => {
    const grant_id = await grant();
    const query = { operation: 'conferences', grant_id, event_id: 'event1', starts_at: now - 7_200_000, ends_at: now - 3_600_000, meeting_code: 'abc-defg-hij' };
    expect(await call({ ...query, meeting_code: 'xxx-yyyy-zzz' })).toMatchObject({ error: 'meeting_changed' });
    const records = await call(query) as any;
    expect(requests.find(url => url.hostname === 'meet.googleapis.com')!.searchParams.get('filter')).toContain('space.meeting_code = "abc-defg-hij"');
    const record = records.conferenceRecords[0];
    expect(await call({ operation: 'participants', grant_id, resource: record.name })).toMatchObject({ error: 'invalid_resource_receipt' });
    const participants = await call({ operation: 'participants', grant_id, resource: record.name, receipt: record.receipt }) as any;
    expect(participants.participants[0].signedinUser).toEqual({ user: 'users/123456', displayName: 'Private name' });
    expect(participants.participants[1].anonymousUser).toEqual({ displayName: 'Private guest' });
    const person = participants.participants[0];
    const sessions = await call({ operation: 'sessions', grant_id, resource: person.name, receipt: person.receipt }) as any;
    expect(sessions.participantSessions).toHaveLength(1);
    expect(await call({ operation: 'sessions', grant_id, resource: person.name.replace('person1', 'other'), receipt: person.receipt })).toMatchObject({ error: 'invalid_resource_receipt' });
  });
  it('lists exact series instances with bounded backfill and pagination', async () => {
    const grant_id = await grant();
    fetcher.mockImplementation(async (url, init) => new URL(url).pathname.endsWith('/instances')
      ? Response.json({ items: [{ ...meeting(), recurringEventId: 'series1' }], nextPageToken: 'page2' }) : provider(url, init));
    const query = { operation: 'instances', grant_id, event_id: 'series1', starts_at: now - 14 * 86_400_000, ends_at: now, page_token: 'page1' };
    expect(await call(query)).toMatchObject({ items: [{ recurringEventId: 'series1' }], nextPageToken: 'page2' });
    const url = new URL(fetcher.mock.calls.at(-1)![0]);
    expect(url.pathname).toBe('/calendar/v3/calendars/team%40example.test/events/series1/instances');
    expect(url.searchParams.get('pageToken')).toBe('page1');
    expect(url.searchParams.get('timeMin')).toBe(new Date(query.starts_at).toISOString());
    for (const range of [{ starts_at: now - 29 * 86_400_000 }, { ends_at: now + 31 * 86_400_000 }, { ends_at: query.starts_at }, { starts_at: NaN }]) {
      fetcher.mockClear();
      expect(await call({ ...query, ...range })).toMatchObject({ error: 'invalid_meeting_window' });
      expect(fetcher).not.toHaveBeenCalled();
    }
    expect(await call(query, 'other')).toMatchObject({ error: 'reconnect_required' });
  });
  it('allows last-week Meet evidence but refuses expired or future meetings', async () => {
    const grant_id = await grant();
    for (const days of [14, 29, -1]) {
      const starts_at = now - days * 86_400_000, ends_at = starts_at + 3_600_000;
      fetcher.mockImplementation(async (url, init) => new URL(url).pathname.endsWith('/events/event1')
        ? Response.json({ ...meeting(), start: { dateTime: new Date(starts_at).toISOString() }, end: { dateTime: new Date(ends_at).toISOString() } }) : provider(url, init));
      const result = await call({ operation: 'conferences', grant_id, event_id: 'event1', starts_at, ends_at, meeting_code: 'abc-defg-hij' });
      if (days === 14) expect(result).toHaveProperty('conferenceRecords');
      else expect(result).toMatchObject({ error: 'invalid_meeting_window' });
    }
  });
  it('receipts cannot be moved between grants, forged, or retained after expiry', async () => {
    const receipt = await resourceReceipt(env, 'grant-one', 'conferenceRecords/one');
    await expect(verifyResourceReceipt(env, receipt, 'grant-one', 'conferenceRecords/one')).resolves.toBeUndefined();
    for (const [value, grant, resource] of [[receipt, 'grant-two', 'conferenceRecords/one'], [receipt, 'grant-one', 'conferenceRecords/two'], [receipt + 'x', 'grant-one', 'conferenceRecords/one']]) await expect(verifyResourceReceipt(env, value, grant, resource)).rejects.toThrow('invalid_resource_receipt');
    vi.setSystemTime(now + 300_001);
    await expect(verifyResourceReceipt(env, receipt, 'grant-one', 'conferenceRecords/one')).rejects.toThrow('invalid_resource_receipt');
  });
  it('keeps Google requests bounded and refuses redirects and malformed/oversized responses', async () => {
    fetcher.mockResolvedValueOnce(Response.json([]));
    await expect(googleJson('https://www.googleapis.com/test')).rejects.toThrow('google_invalid_response');
    fetcher.mockResolvedValueOnce(new Response('x'.repeat(1_048_577)));
    await expect(googleJson('https://www.googleapis.com/test')).rejects.toThrow('google_invalid_response');
    fetcher.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: 'https://evil.test' } }));
    await expect(googleJson('https://www.googleapis.com/test')).rejects.toThrow('google_unavailable');
    expect(fetcher.mock.calls.every(([, init]) => init?.redirect === 'manual' && init.signal)).toBe(true);
  });
});

it('callback forwards only code/state to the pinned app; completion still requires its user', async () => {
  const start = await approvedStart({ operation: 'start', callback_path: '/callback', return_to: '/settings' });
  const state = new URL(start.authorization_url as string).searchParams.get('state')!;
  const router = new Hono<{ Bindings: Env }>().route('/v1', googleCalendarRoutes);
  const response = await router.request(`/v1/connectors/google-calendar/callback?${new URLSearchParams({ code: 'one-use-code', state })}`, { headers: { Cookie: start.cookie } }, env);
  expect(response.status).toBe(302);
  expect(response.headers.get('Location')).toBe(`https://hiring.proappstore.online/callback?code=one-use-code&state=${state}`);
  expect(response.headers.get('Cache-Control')).toContain('no-store');
  expect(fetcher).not.toHaveBeenCalled();
  expect((await router.request('/v1/connectors/google-calendar/callback?state=invalid', {}, env)).status).toBe(400);
});

async function connectApp(appId: string, capabilities = ['calendar.read', 'meet.read']) {
  const start = await call({ operation: 'start', callback_path: '/callback', return_to: '/', capabilities }, appId);
  expect(start).toHaveProperty('authorization_url');
  const state = new URL(start.authorization_url as string).searchParams.get('state')!;
  const accepted = await approve(state, capabilities);
  expect(await call({ operation: 'complete', state, code: 'code' }, appId)).toHaveProperty('email');
  const grant = await call({ operation: 'grant', calendar_id: 'team@example.test' }, appId);
  expect(grant).toHaveProperty('grant_id');
  return { state, grant_id: grant.grant_id as string, ...accepted };
}
describe('independent app capabilities and consent (#539)', () => {
  it('connecting and reconnecting a second app preserves the first app and its pending consent', async () => {
    const first = await connectApp('hiring');
    const second = await connectApp('other');
    expect(await call({ operation: 'events', grant_id: first.grant_id }, 'hiring', null)).toHaveProperty('items');
    const pending = await call({ operation: 'start', callback_path: '/callback', return_to: '/' }, 'hiring');
    const state = new URL(pending.authorization_url as string).searchParams.get('state')!;
    await approve(state);
    await connectApp('other');
    expect(await call({ operation: 'grant_status', grant_id: second.grant_id }, 'other')).toMatchObject({ error: 'reconnect_required' });
    expect(await call({ operation: 'grant_status', grant_id: first.grant_id })).toHaveProperty('grant_id');
    expect(await call({ operation: 'complete', state, code: 'code' })).toHaveProperty('email');
    expect((await call({ operation: 'status' }, 'other')).authorization_version).toBe(2);
    expect(db.sql.prepare('SELECT version FROM google_calendar_accounts').get()!.version).toBe(1);
  });
  it('requests Calendar only when selected and never transfers another app\'s Meet permission', async () => {
    fetcher.mockImplementation(async (url, init) => new URL(url).hostname === 'oauth2.googleapis.com'
      ? Response.json({ access_token: 'private-access', refresh_token: 'private-refresh', expires_in: 3600, scope: GOOGLE_CALENDAR_SCOPES.filter(s => !s.includes('meetings')).join(' ') }) : provider(url, init));
    const first = await connectApp('hiring', ['calendar.read']);
    expect(first.url.searchParams.get('scope')).not.toContain('meetings.space');
    expect(first.url.searchParams.get('include_granted_scopes')).toBe('true');
    fetcher.mockImplementation(provider);
    const second = await connectApp('other');
    expect(await call({ operation: 'conferences', grant_id: first.grant_id })).toMatchObject({ error: 'capability_not_granted', status: 403 });
    expect(await call({ operation: 'events', grant_id: first.grant_id })).toHaveProperty('items');
    expect(await call({ operation: 'status' })).toMatchObject({ capabilities: ['calendar.read'], consent_version: 2, consented_at: now });
    expect(await call({ operation: 'grant_status', grant_id: second.grant_id }, 'other')).toHaveProperty('grant_id');
  });
  it('refuses identity substitution and scope reduction without replacing the shared credential', async () => {
    const first = await connectApp('hiring');
    const before = db.sql.prepare('SELECT * FROM google_calendar_accounts').get();
    const begin = async () => {
      const start = await call({ operation: 'start', callback_path: '/callback', return_to: '/', capabilities: ['calendar.read'] }, 'other');
      const state = new URL(start.authorization_url as string).searchParams.get('state')!;
      await approve(state, ['calendar.read']); return state;
    };
    const mismatch = await begin();
    fetcher.mockImplementation(async (url, init) => new URL(url).pathname.endsWith('/userinfo') ? Response.json({ sub: '999999', email: 'another@example.test', email_verified: true }) : provider(url, init));
    expect(await call({ operation: 'complete', state: mismatch, code: 'code' }, 'other')).toMatchObject({ error: 'google_account_mismatch' });
    expect(db.sql.prepare('SELECT * FROM google_calendar_accounts').get()).toEqual(before);
    const reduced = await begin();
    fetcher.mockImplementation(async (url, init) => new URL(url).hostname === 'oauth2.googleapis.com'
      ? Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600, scope: GOOGLE_CALENDAR_SCOPES.filter(s => !s.includes('meetings')).join(' ') }) : provider(url, init));
    expect(await call({ operation: 'complete', state: reduced, code: 'code' }, 'other')).toMatchObject({ error: 'missing_google_permissions' });
    expect(db.sql.prepare('SELECT * FROM google_calendar_accounts').get()).toEqual(before);
    expect(await call({ operation: 'events', grant_id: first.grant_id })).toHaveProperty('items');
  });
  it('a per-app disconnect preserves another app; global disconnect removes every app grant and pending request', async () => {
    const first = await connectApp('hiring'), second = await connectApp('other');
    expect(await call({ operation: 'disconnect_app', expected_version: 0 }, 'other')).toMatchObject({ error: 'connection_changed' });
    expect(await call({ operation: 'disconnect_app', expected_version: 1 }, 'other')).toEqual({ disconnected: true });
    expect(await call({ operation: 'events', grant_id: first.grant_id })).toHaveProperty('items');
    expect(await call({ operation: 'grant_status', grant_id: second.grant_id }, 'other')).toMatchObject({ error: 'reconnect_required' });
    await call({ operation: 'start', callback_path: '/callback', return_to: '/' }, 'other');
    expect(await call({ operation: 'disconnect_account', expected_version: 1 })).toEqual({ disconnected: true, provider_revoked: true });
    for (const table of ['google_calendar_app_authorizations', 'google_calendar_grants', 'google_calendar_oauth_states']) expect(db.sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n).toBe(0);
  });
  it('an old refresh cannot overwrite a second app\'s newer consent and scope upgrade', async () => {
    fetcher.mockImplementation(async (url, init) => new URL(url).hostname === 'oauth2.googleapis.com'
      ? Response.json({ access_token: 'private-access', refresh_token: 'private-refresh', expires_in: 3600, scope: GOOGLE_CALENDAR_SCOPES.filter(s => !s.includes('meetings')).join(' ') }) : provider(url, init));
    const first = await connectApp('hiring', ['calendar.read']);
    vi.setSystemTime(now + 3_600_001);
    const start = await call({ operation: 'start', callback_path: '/callback', return_to: '/' }, 'other');
    const state = new URL(start.authorization_url as string).searchParams.get('state')!; await approve(state);
    fetcher.mockImplementation(async (url, init) => {
      if (new URL(url).hostname === 'oauth2.googleapis.com' && (init?.body as URLSearchParams).get('grant_type') === 'refresh_token') {
        expect(await call({ operation: 'complete', state, code: 'code' }, 'other')).toHaveProperty('email');
        return Response.json({ access_token: 'stale-access', expires_in: 3600, scope: GOOGLE_CALENDAR_SCOPES.filter(s => !s.includes('meetings')).join(' ') });
      }
      return provider(url, init);
    });
    expect(await call({ operation: 'events', grant_id: first.grant_id })).toHaveProperty('items');
    const row = db.sql.prepare('SELECT credential_revision, scopes_json FROM google_calendar_accounts').get()!;
    expect(row.credential_revision).toBe(2);
    expect(row.scopes_json).toContain('meetings.space.readonly');
    expect(await call({ operation: 'status' }, 'other')).toMatchObject({ connected: true, capabilities: ['calendar.read', 'meet.read'] });
  });
  it('GET and direct completion cannot bypass personally approved platform consent', async () => {
    const start = await call({ operation: 'start', callback_path: '/callback', return_to: '/' });
    const url = new URL(start.authorization_url as string), state = url.searchParams.get('state')!;
    expect(url.origin).toBe(API);
    const page = await consentRouter.request(url.href, {}, env);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('First, confirm');
    expect(db.sql.prepare('SELECT consented_at FROM google_calendar_oauth_states').get()!.consented_at).toBeNull();
    expect(await call({ operation: 'complete', state, code: 'code' })).toMatchObject({ error: 'platform_consent_required' });
    expect((await consentRouter.request(`${API}/v1/connectors/google-calendar/callback?${new URLSearchParams({ state, code: 'code' })}`, {}, env)).status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('cannot reuse an approved legacy browser binding as first-party authentication proof', async () => {
    const start = await approvedStart({ operation: 'start', callback_path: '/callback', return_to: '/' });
    const state = start.google_url.searchParams.get('state')!;
    db.sql.exec('UPDATE google_calendar_oauth_states SET browser_verified_at=NULL');
    expect((await consentRouter.request(`${API}${consentUrlForTest(state)}`, { headers: { Cookie: start.cookie } }, env)).status).toBe(400);
    expect((await consentRouter.request(`${API}/v1/connectors/google-calendar/callback?${new URLSearchParams({ state, code: 'code' })}`, { headers: { Cookie: start.cookie } }, env)).status).toBe(400);
    expect(await call({ operation: 'complete', state, code: 'code' })).toMatchObject({ error: 'platform_consent_required' });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('refuses app-bound, workload and unproven credentials on both consent sign-in paths', async () => {
    const start = await call({ operation: 'start', callback_path: '/callback', return_to: '/' });
    const state = new URL(start.authorization_url as string).searchParams.get('state')!;
    const credentials = [
      {},
      { cred: credentialContext('app_bound', 'hiring') },
      { cred: credentialContext('workload_session') },
      { cred: { v: 2, kind: 'first_party_session' } },
      { cred: credentialContext('first_party_session'), via: 'oidc-e2e' },
    ];
    for (const [index, context] of credentials.entries()) {
      const claims = { uid: USER, roles: ['user'], auth_time: Math.floor(Date.now() / 1000), auth_method: 'github', ...context };
      const token = await mintSession(claims, env.SESSION_SIGNING_KEY);
      const post = await consentRouter.request(`${API}/v1/connectors/google-calendar/session?state=${state}`, { method: 'POST', headers: { Origin: API, Authorization: `Bearer ${token}` } }, env);
      expect(post.status).toBe(403);
      expect(post.headers.get('Set-Cookie')).toBeNull();
      const code = `untrusted-context-${index}`;
      db.sql.prepare('INSERT INTO auth_exchange_codes (code_hash,claims,expires_at,created_at) VALUES (?,?,?,?)').run(await hashState(code), JSON.stringify(claims), now + 60_000, now);
      const get = await consentRouter.request(`${API}/v1/connectors/google-calendar/session?${new URLSearchParams({ state, code })}`, {}, env);
      expect(get.status).toBe(400);
      expect(get.headers.get('Set-Cookie')).toBeNull();
    }
    expect(db.sql.prepare('SELECT browser_hash,consented_at FROM google_calendar_oauth_states').get()).toEqual({ browser_hash: null, consented_at: null });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('requires the initiating identity, a fresh interactive login, correct origin, browser and CSRF', async () => {
    const start = await call({ operation: 'start', callback_path: '/callback', return_to: '/', capabilities: ['calendar.read'] });
    const state = new URL(start.authorization_url as string).searchParams.get('state')!;
    const token = (uid: string, authTime = Math.floor(Date.now() / 1000)) => mintSession({ uid, roles: ['user'], auth_time: authTime, auth_method: 'github', cred: credentialContext('first_party_session') }, env.SESSION_SIGNING_KEY);
    const session = (jwt: string, origin = API) => consentRouter.request(`${API}/v1/connectors/google-calendar/session?state=${state}`, { method: 'POST', headers: { Origin: origin, Authorization: `Bearer ${jwt}` } }, env);
    expect((await session(await token(OTHER))).status).toBe(403);
    expect((await session(await token(USER, Math.floor(Date.now() / 1000) - 301))).status).toBe(403);
    expect((await session(await token(USER), 'https://hiring.proappstore.online')).status).toBe(403);
    const bound = await session(await token(USER)), cookie = bound.headers.get('Set-Cookie')!.split(';')[0]!;
    const content = await (await consentRouter.request(`${API}${consentUrlForTest(state)}`, { headers: { Cookie: cookie } }, env)).text();
    const csrf = content.match(/name="csrf" value="([^"]+)"/)![1]!;
    const submit = (proof: string, browser = cookie, origin = API, capability = 'calendar.read') => {
      const body = new FormData(); body.set('csrf', proof); body.set('decision', 'allow'); body.append('capability', 'calendar.read'); if (capability !== 'calendar.read') body.append('capability', capability);
      return consentRouter.request(`${API}${consentUrlForTest(state)}`, { method: 'POST', headers: { Origin: origin, Cookie: browser }, body }, env);
    };
    expect((await submit('forged')).status).toBe(400);
    expect((await submit(csrf, '')).status).toBe(400);
    expect((await submit(csrf, cookie, 'https://other.proappstore.online')).status).toBe(400);
    expect((await submit(csrf, cookie, API, 'meet.read')).status).toBe(400);
    expect((await submit(csrf)).status).toBe(302);
    expect((await submit(csrf)).status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('redeems OAuth sign-in only for the initiating PAS identity and keeps the session out of app URLs', async () => {
    const start = await call({ operation: 'start', callback_path: '/callback', return_to: '/' });
    const state = new URL(start.authorization_url as string).searchParams.get('state')!;
    const code = 'one-time-pas-login';
    db.sql.prepare('INSERT INTO auth_exchange_codes (code_hash,claims,expires_at,created_at) VALUES (?,?,?,?)').run(await hashState(code), JSON.stringify({ uid: USER, roles: ['user'], auth_time: Math.floor(Date.now() / 1000), auth_method: 'github', cred: credentialContext('first_party_session') }), now + 60_000, now);
    const response = await consentRouter.request(`${API}/v1/connectors/google-calendar/session?${new URLSearchParams({ state, code })}`, {}, env);
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe(consentUrlForTest(state));
    expect(response.headers.get('Location')).not.toContain('code=');
    expect(response.headers.get('Set-Cookie')).toContain('HttpOnly');
    expect(response.headers.get('Set-Cookie')).toContain('__Host-');
    expect((await consentRouter.request(`${API}/v1/connectors/google-calendar/session?${new URLSearchParams({ state, code })}`, {}, env)).status).toBe(400);
  });
  it('explains a different sign-in account and retries only the still-unapproved request', async () => {
    const start = await call({ operation: 'start', callback_path: '/callback', return_to: '/settings' });
    const state = new URL(start.authorization_url as string).searchParams.get('state')!;
    const code = 'wrong-account-login';
    db.sql.prepare('INSERT INTO auth_exchange_codes (code_hash,claims,expires_at,created_at) VALUES (?,?,?,?)').run(await hashState(code), JSON.stringify({ uid: OTHER, roles: ['user'], auth_time: Math.floor(Date.now() / 1000), auth_method: 'github', cred: credentialContext('first_party_session') }), now + 60_000, now);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await consentRouter.request(`${API}/v1/connectors/google-calendar/session?${new URLSearchParams({ state, code })}`, {}, env);
    expect(response.status).toBe(400);
    const content = await response.text();
    expect(content).toContain('Choose the same ProAppStore account');
    expect(content).toContain(`href="${consentUrlForTest(state)}"`);
    expect(content).toContain('https://hiring.proappstore.online/settings');
    expect(content).not.toContain(code);
    expect(warning.mock.calls).toEqual([['[google_connector_consent]', { step: 'sign_in', code: 'wrong_pas_account' }]]);
    expect(db.sql.prepare('SELECT browser_hash,consented_at,consumed_at FROM google_calendar_oauth_states').get()).toEqual({ browser_hash: null, consented_at: null, consumed_at: null });
    const retried = await consentRouter.request(`${API}${consentUrlForTest(state)}`, {}, env);
    expect(retried.status).toBe(200);
    expect(await retried.text()).toContain('First, confirm');
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('expired and completed requests offer only a fresh app connection, never a sign-in replay', async () => {
    const started = await call({ operation: 'start', callback_path: '/callback', return_to: '/settings' });
    vi.setSystemTime(now + 600_001);
    const expired = await consentRouter.request(started.authorization_url as string, {}, env);
    expect(expired.status).toBe(400);
    const content = await expired.text();
    expect(content).toContain('This connection request expired or was already used');
    expect(content).toContain('https://hiring.proappstore.online/settings');
    expect(content).not.toContain('Try sign-in again');
    expect(expired.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(expired.headers.get('Cache-Control')).toContain('no-store');
    db.sql.exec("UPDATE google_calendar_oauth_states SET return_to='https://external.example.test/collect'");
    const invalidLink = await consentRouter.request(started.authorization_url as string, {}, env);
    expect(await invalidLink.text()).not.toContain('external.example.test');
    vi.setSystemTime(now);
    const completed = await connect();
    const used = await consentRouter.request(`${API}${consentUrlForTest(completed.state)}`, {}, env);
    expect(used.status).toBe(400);
    expect(await used.text()).not.toContain('Try sign-in again');
  });
  it('lost browser proof explains recovery without exposing or accepting the provider code', async () => {
    const start = await approvedStart({ operation: 'start', callback_path: '/callback', return_to: '/settings' });
    const state = start.google_url.searchParams.get('state')!;
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await consentRouter.request(`${API}/v1/connectors/google-calendar/callback?${new URLSearchParams({ state, code: 'provider-private-code' })}`, {}, env);
    expect(response.status).toBe(400);
    const content = await response.text();
    expect(content).toContain('Continue in the same browser');
    expect(content).not.toContain('provider-private-code');
    expect(content).not.toContain('Try sign-in again');
    expect(warning.mock.calls).toEqual([['[google_connector_consent]', { step: 'callback', code: 'invalid_browser' }]]);
    expect(db.sql.prepare('SELECT consumed_at FROM google_calendar_oauth_states').get()!.consumed_at).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('contract changes revoke only the changed app and cannot resurrect old grants on rollback', async () => {
    const first = await connectApp('hiring'), second = await connectApp('other');
    const pending = await call({ operation: 'start', callback_path: '/callback', return_to: '/' });
    const state = new URL(pending.authorization_url as string).searchParams.get('state')!;
    db.sql.exec("UPDATE app_connectors SET contract_hash = 'updated' WHERE app_id='hiring'");
    db.sql.exec("UPDATE app_connectors SET contract_hash = 'legacy' WHERE app_id='hiring'");
    expect(await call({ operation: 'grant_status', grant_id: first.grant_id })).toMatchObject({ error: 'reconnect_required' });
    expect(await call({ operation: 'complete', state, code: 'code' })).toMatchObject({ error: 'expired_or_used_callback' });
    expect(await call({ operation: 'events', grant_id: second.grant_id }, 'other')).toHaveProperty('items');
  });
});
const consentUrlForTest = (state: string) => `/v1/connectors/google-calendar/consent?state=${state}`;

it('registration requires disclosures for new Google apps, defaults to Calendar and preserves unchanged deployments', async () => {
  db.sql.exec("DELETE FROM app_connectors WHERE app_id='hiring'");
  const bare = { name: 'calendar', kind: 'google_calendar', modes: ['oauth'] };
  expect((await replaceAppTools(db, 'hiring', [], env, { connectors: [bare] })).status).toBe(400);
  expect((await replaceAppTools(db, 'hiring', [], env, { connectors: [{ ...bare, disclosure }] })).status).toBe(200);
  const policy = db.sql.prepare("SELECT * FROM app_connectors WHERE app_id='hiring'").get()!;
  expect(policy.capabilities_json).toBe('["calendar.read"]');
  // Golden from the version-1 publisher contract; stronger sign-in proof must
  // not revoke users simply because their publisher deploys unchanged fields.
  expect(policy.contract_hash).toBe('6qTJswfNioX7rpOgxr-8ed8eMoRmEDQXEn-v34wAjjY');
  const connected = await connectApp('hiring', ['calendar.read']);
  expect((await replaceAppTools(db, 'hiring', [], env, { connectors: [{ ...bare, disclosure }] })).status).toBe(200);
  expect(await call({ operation: 'grant_status', grant_id: connected.grant_id })).toHaveProperty('grant_id');
  expect((await replaceAppTools(db, 'hiring', [], env, { connectors: [bare] })).status).toBe(200);
  expect(db.sql.prepare("SELECT contract_hash FROM app_connectors WHERE app_id='hiring'").get()!.contract_hash).toBe(policy.contract_hash);
  expect(await call({ operation: 'grant_status', grant_id: connected.grant_id })).toHaveProperty('grant_id');
  await replaceAppTools(db, 'hiring', [], env, { connectors: [{ ...bare, disclosure: { ...disclosure, audience: 'Only explicitly selected project members see records.' } }] });
  expect(await call({ operation: 'grant_status', grant_id: connected.grant_id })).toMatchObject({ error: 'reconnect_required' });
});

it('escapes publisher disclosures and cancellation destroys the pending request without calling Google', async () => {
  const unsafe = { ...disclosure, purpose: '<script>window.publisherInjected = true</script> Meeting records.' };
  db.sql.prepare("UPDATE app_connectors SET disclosure_json=? WHERE app_id='hiring'").run(JSON.stringify(unsafe));
  const start = await call({ operation: 'start', callback_path: '/callback', return_to: '/' });
  const state = new URL(start.authorization_url as string).searchParams.get('state')!;
  const token = await mintSession({ uid: USER, roles: ['user'], auth_time: Math.floor(Date.now() / 1000), auth_method: 'github', cred: credentialContext('first_party_session') }, env.SESSION_SIGNING_KEY);
  const session = await consentRouter.request(`${API}/v1/connectors/google-calendar/session?state=${state}`, { method: 'POST', headers: { Origin: API, Authorization: `Bearer ${token}` } }, env);
  const cookie = session.headers.get('Set-Cookie')!.split(';')[0]!;
  const page = await consentRouter.request(`${API}${consentUrlForTest(state)}`, { headers: { Cookie: cookie } }, env), content = await page.text();
  expect(content).toContain('&lt;script&gt;');
  expect(content).not.toContain('<script>window.publisherInjected');
  expect(page.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
  expect(page.headers.get('Referrer-Policy')).toBe('same-origin');
  const body = new FormData(); body.set('decision', 'deny'); body.set('csrf', content.match(/name="csrf" value="([^"]+)"/)![1]!);
  const cancelled = await consentRouter.request(`${API}${consentUrlForTest(state)}`, { method: 'POST', headers: { Origin: API, Cookie: cookie }, body }, env);
  expect(cancelled.status).toBe(302);
  expect(cancelled.headers.get('Location')).toBe(`https://hiring.proappstore.online/callback?error=google_cancelled&state=${state}`);
  expect(await call({ operation: 'complete', state, code: 'code' })).toMatchObject({ error: 'expired_or_used_callback' });
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([true, false])('the platform global-disconnect control requires explicit confirmation and cannot be replayed (Google confirms: %s)', async confirmed => {
  fetcher.mockImplementation(async (url, init) => new URL(url).pathname === '/revoke' && !confirmed ? new Response(null, { status: 503 }) : provider(url, init));
  await connectApp('hiring'); await connectApp('other');
  const start = await call({ operation: 'start', callback_path: '/callback', return_to: '/' });
  const state = new URL(start.authorization_url as string).searchParams.get('state')!;
  const token = await mintSession({ uid: USER, roles: ['user'], auth_time: Math.floor(Date.now() / 1000), auth_method: 'github', cred: credentialContext('first_party_session') }, env.SESSION_SIGNING_KEY);
  const session = await consentRouter.request(`${API}/v1/connectors/google-calendar/session?state=${state}`, { method: 'POST', headers: { Origin: API, Authorization: `Bearer ${token}` } }, env);
  const cookie = session.headers.get('Set-Cookie')!.split(';')[0]!;
  const content = await (await consentRouter.request(`${API}${consentUrlForTest(state)}`, { headers: { Cookie: cookie } }, env)).text();
  expect(content).toContain('Disconnect the shared Google account for apps using it');
  const body = new FormData(); body.set('decision', 'disconnect_all'); body.set('expected_version', '1'); body.set('csrf', content.match(/name="csrf" value="([^"]+)"/)![1]!);
  const submit = () => consentRouter.request(`${API}${consentUrlForTest(state)}`, { method: 'POST', headers: { Origin: API, Cookie: cookie }, body }, env);
  expect((await submit()).status).toBe(400);
  expect(await call({ operation: 'status' }, 'other')).toMatchObject({ connected: true });
  expect(requests.some(url => url.pathname === '/revoke')).toBe(false);
  body.set('confirm_global', 'yes');
  const done = await submit(), doneContent = await done.text();
  expect(done.status).toBe(200);
  expect(doneContent).toContain('Google disconnected');
  expect(doneContent.includes('https://myaccount.google.com/connections')).toBe(!confirmed);
  expect(await call({ operation: 'status' }, 'other')).toMatchObject({ connected: false });
  expect((await submit()).status).toBe(400);
});

describe('user connection management (#537)', () => {
  const connections = async (cred: ReturnType<typeof credentialContext> | null = credentialContext('first_party_session'), userId = USER, claims: Record<string, unknown> = {}) => {
    const token = await mintSession({ uid: userId, roles: ['user'], auth_time: Math.floor(Date.now() / 1000), auth_method: 'github', ...(cred ? { cred } : {}), ...claims }, env.SESSION_SIGNING_KEY);
    return (path: string, body?: Record<string, unknown>) => consentRouter.request(`${API}/v1/connectors/google-calendar/connections${path}`, {
      method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
    }, env);
  };
  const authorizations = () => db.sql.prepare('SELECT app_id FROM google_calendar_app_authorizations ORDER BY app_id').all().map(r => r.app_id);

  it('an app is told how many apps share the account, never which', async () => {
    await connectApp('hiring');
    expect(await call({ operation: 'status' })).toMatchObject({ connected: true, authorized_apps: 1 });
    await connectApp('other');
    const status = await call({ operation: 'status' });
    expect(status).toMatchObject({ authorized_apps: 2 });
    expect(JSON.stringify(status)).not.toContain('other');
    expect(await call({ operation: 'status' }, 'hiring', actor(OTHER))).toMatchObject({ connected: false, authorized_apps: 0 });
  });

  it('lists every app the person connected, with capabilities and consent, and nothing for another person', async () => {
    await connectApp('hiring', ['calendar.read']); await connectApp('other');
    const response = await (await connections())('');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      account: { email: 'organizer@example.test', version: 1 }, warning: expect.stringContaining('apps listed under it'),
      apps: [{ app_id: 'hiring', capabilities: ['calendar.read'], authorization_version: 1, consent_version: 2, legacy: false },
        { app_id: 'other', capabilities: ['calendar.read', 'meet.read'], authorization_version: 1, legacy: false }],
    });
    expect(await (await (await connections(credentialContext('first_party_session'), OTHER))('')).json()).toMatchObject({ account: null, apps: [] });
  });

  it('shows pre-consent access as legacy rather than inventing a consent', async () => {
    await connectApp('hiring');
    db.sql.exec('UPDATE google_calendar_app_authorizations SET consent_version = 0, consented_at = NULL');
    expect(await (await (await connections())('')).json()).toMatchObject({ apps: [{ app_id: 'hiring', legacy: true, consented_at: null }] });
  });

  it('revokes one app and leaves the other app, the shared account and its grants working', async () => {
    const first = await connectApp('hiring'); const second = await connectApp('other');
    const send = await connections();
    expect((await send('/apps/other/revoke', { expected_authorization_version: 99 })).status).toBe(409);
    expect(authorizations()).toEqual(['hiring', 'other']);
    expect(await (await send('/apps/other/revoke', { expected_authorization_version: 1 })).json()).toEqual({ disconnected: true });
    expect(authorizations()).toEqual(['hiring']);
    expect(await call({ operation: 'events', grant_id: first.grant_id })).toHaveProperty('items');
    expect(await call({ operation: 'grant_status', grant_id: second.grant_id }, 'other')).toMatchObject({ error: 'reconnect_required' });
    expect(await call({ operation: 'status' })).toMatchObject({ connected: true, authorized_apps: 1 });
    expect((await send('/apps/other/revoke', { expected_authorization_version: 1 })).status).toBe(409);
  });

  it('a reconnect after revocation works and does not disturb the other app', async () => {
    const first = await connectApp('hiring'); await connectApp('other');
    await (await connections())('/apps/other/revoke', { expected_authorization_version: 1 });
    await connectApp('other');
    expect(authorizations()).toEqual(['hiring', 'other']);
    expect(await call({ operation: 'events', grant_id: first.grant_id })).toHaveProperty('items');
  });

  it('only the person themselves can manage: an app-bound, workload or unproven credential cannot', async () => {
    await connectApp('hiring'); await connectApp('other');
    for (const cred of [credentialContext('app_session', 'hiring'), credentialContext('workload_session'), null]) {
      const send = await connections(cred);
      for (const [path, body] of [['', undefined], ['/apps/other/revoke', { expected_authorization_version: 1 }], ['/disconnect', { expected_version: 1, acknowledged_apps: 2 }]] as const) {
        const response = await send(path, body);
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: 'personal_sign_in_required' });
      }
    }
    expect((await (await connections(credentialContext('first_party_session'), USER, { via: 'oidc-e2e' }))('')).status).toBe(403);
    expect(authorizations()).toEqual(['hiring', 'other']);
  });

  it('a person cannot revoke or disconnect for someone else', async () => {
    await connectApp('hiring');
    const send = await connections(credentialContext('first_party_session'), OTHER);
    expect((await send('/apps/hiring/revoke', { expected_authorization_version: 1 })).status).toBe(409);
    expect((await send('/disconnect', { expected_version: 1, acknowledged_apps: 0 })).status).toBe(409);
    expect(await call({ operation: 'status' })).toMatchObject({ connected: true });
  });

  it('shared-account disconnect needs the count of affected apps and a recent sign-in', async () => {
    await connectApp('hiring'); await connectApp('other');
    const send = await connections();
    for (const acknowledged_apps of [undefined, 0, 1, 3, '2']) {
      const response = await send('/disconnect', { expected_version: 1, acknowledged_apps });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'cross_app_acknowledgement_required' });
    }
    expect(await call({ operation: 'status' }, 'other')).toMatchObject({ connected: true, authorized_apps: 2 });
    const stale = await connections(credentialContext('first_party_session'), USER, { auth_time: Math.floor(Date.now() / 1000) - 86_400 });
    expect(await (await stale('/disconnect', { expected_version: 1, acknowledged_apps: 2 })).json()).toEqual({ error: 'recent_sign_in_required' });
    expect(authorizations()).toEqual(['hiring', 'other']);
    expect((await send('/disconnect', { expected_version: 99, acknowledged_apps: 2 })).status).toBe(409);
    expect(await (await send('/disconnect', { expected_version: 1, acknowledged_apps: 2 })).json()).toEqual({ disconnected: true, provider_revoked: true });
    expect(authorizations()).toEqual([]);
    expect(await call({ operation: 'status' })).toMatchObject({ connected: false });
    expect(db.sql.prepare('SELECT status, credential_ct FROM google_calendar_accounts').get()).toEqual({ status: 'disconnected', credential_ct: null });
  });

  it('a person with the account connected but no app authorized can still disconnect it', async () => {
    await connectApp('hiring');
    const send = await connections();
    await send('/apps/hiring/revoke', { expected_authorization_version: 1 });
    expect(await (await send('/disconnect', { expected_version: 1, acknowledged_apps: 0 })).json()).toEqual({ disconnected: true, provider_revoked: true });
  });

  it('an app can end the shared account for others only by acknowledging how many apps it affects', async () => {
    await connectApp('hiring'); await connectApp('other');
    for (const acknowledged_apps of [undefined, 1, 3, '2']) {
      expect(await call({ operation: 'disconnect_account', expected_version: 1, acknowledged_apps })).toEqual({ error: 'cross_app_acknowledgement_required', status: 409 });
    }
    expect(authorizations()).toEqual(['hiring', 'other']);
    expect(await call({ operation: 'disconnect_account', expected_version: 1, acknowledged_apps: 2 })).toEqual({ disconnected: true, provider_revoked: true });
    expect(authorizations()).toEqual([]);
  });

  it('an app connected after the warning was shown makes the disconnect fail closed', async () => {
    await connectApp('hiring'); await connectApp('other');
    const prepare = db.prepare.bind(db);
    let injected = false;
    vi.spyOn(db, 'prepare').mockImplementation(query => {
      if (!injected && query.startsWith('UPDATE google_calendar_accounts SET version')) {
        injected = true;
        db.sql.exec("INSERT INTO apps (id,creator_id,created_at) VALUES ('late','gh:2',0); INSERT INTO google_calendar_app_authorizations (app_id,user_id,account_version) VALUES ('late','gh:1',1)");
      }
      return prepare(query);
    });
    expect(await call({ operation: 'disconnect_account', expected_version: 1, acknowledged_apps: 2 })).toEqual({ error: 'connection_changed', status: 409 });
    expect(authorizations()).toEqual(['hiring', 'late', 'other']);
    expect(await call({ operation: 'status' })).toMatchObject({ connected: true });
  });
});

describe('provider-side revocation on shared-account disconnect (#727)', () => {
  const REVOKE = 'https://oauth2.googleapis.com/revoke';
  const revocations = () => fetcher.mock.calls.filter(([url]) => new URL(url).pathname === '/revoke');
  const answerRevoke = (answer: () => Promise<Response>) => fetcher.mockImplementation(async (url, init) => new URL(url).pathname === '/revoke' ? answer() : provider(url, init));
  const stored = (userId = USER) => db.sql.prepare('SELECT status, credential_ct FROM google_calendar_accounts WHERE user_id = ?').get(userId);
  const erased = { status: 'disconnected', credential_ct: null };
  const disconnect = () => call({ operation: 'disconnect_account', expected_version: 1 });

  it('erases locally first, then revokes the refresh token in the form body only', async () => {
    await connectApp('hiring');
    let atRevoke: unknown;
    answerRevoke(async () => { atRevoke = stored(); return new Response(''); });
    expect(await disconnect()).toEqual({ disconnected: true, provider_revoked: true });
    expect(atRevoke).toEqual(erased);
    expect(revocations()).toHaveLength(1);
    const [url, init] = revocations()[0]!;
    expect(String(url)).toBe(REVOKE);
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual' });
    expect(String(init.body)).toBe('token=private-refresh');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('a token Google no longer recognises counts as revoked', async () => {
    await connectApp('hiring');
    answerRevoke(async () => Response.json({ error: 'invalid_token', error_description: 'Token expired or revoked' }, { status: 400 }));
    expect(await disconnect()).toEqual({ disconnected: true, provider_revoked: true });
  });

  it.each<[string, () => Promise<Response>]>([
    ['a server error', async () => Response.json({ error: 'private-provider-body' }, { status: 503 })],
    ['another 400', async () => Response.json({ error: 'invalid_request' }, { status: 400 })],
    ['an unreadable 400', async () => new Response('private-provider-body', { status: 400 })],
    ['invalid_token under another status', async () => Response.json({ error: 'invalid_token' }, { status: 500 })],
    ['a redirect', async () => new Response(null, { status: 302, headers: { Location: 'https://unexpected.example/' } })],
    ['a timeout', async () => { throw new DOMException('private-refresh timed out', 'TimeoutError'); }],
  ])('%s still disconnects, reports false and logs nothing', async (_name, answer) => {
    await connectApp('hiring');
    const logs = (['log', 'info', 'warn', 'error'] as const).map(level => vi.spyOn(console, level).mockImplementation(() => {}));
    answerRevoke(answer);
    expect(await disconnect()).toEqual({ disconnected: true, provider_revoked: false });
    expect(revocations()).toHaveLength(1);
    expect(stored()).toEqual(erased);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });

  it('an undecryptable credential still disconnects without calling Google', async () => {
    await connectApp('hiring');
    db.sql.exec("UPDATE google_calendar_accounts SET credential_ct = x'00'");
    expect(await disconnect()).toEqual({ disconnected: true, provider_revoked: false });
    expect(stored()).toEqual(erased);
    expect(revocations()).toHaveLength(0);
  });

  it('a failed version guard makes no Google call', async () => {
    await connectApp('hiring');
    expect(await call({ operation: 'disconnect_account', expected_version: 99 })).toMatchObject({ error: 'connection_changed' });
    expect(stored()).toMatchObject({ status: 'connected' });
    expect(revocations()).toHaveLength(0);
  });

  it('keeps the grant while another PAS account uses the same Google identity, and revokes it with the last one', async () => {
    await connectApp('hiring');
    const start = await call({ operation: 'start', callback_path: '/callback', return_to: '/' }, 'hiring', actor(OTHER));
    const state = new URL(start.authorization_url as string).searchParams.get('state')!;
    await approve(state, undefined, OTHER);
    expect(await call({ operation: 'complete', state, code: 'code' }, 'hiring', actor(OTHER))).toHaveProperty('email');
    expect(await disconnect()).toEqual({ disconnected: true, provider_revoked: false });
    expect(stored()).toEqual(erased);
    expect(revocations()).toHaveLength(0);
    expect(await call({ operation: 'calendars' }, 'hiring', actor(OTHER))).toHaveProperty('calendars');
    expect(await call({ operation: 'disconnect_account', expected_version: 1 }, 'hiring', actor(OTHER))).toEqual({ disconnected: true, provider_revoked: true });
    expect(revocations()).toHaveLength(1);
  });

  it('revoking one app, by the app or by the person, makes no Google call', async () => {
    await connectApp('hiring'); await connectApp('other');
    expect(await call({ operation: 'disconnect_app', expected_version: 1 }, 'other')).toEqual({ disconnected: true });
    const token = await mintSession({ uid: USER, roles: ['user'], auth_time: Math.floor(Date.now() / 1000), auth_method: 'github', cred: credentialContext('first_party_session') }, env.SESSION_SIGNING_KEY);
    const revoked = await consentRouter.request(`${API}/v1/connectors/google-calendar/connections/apps/hiring/revoke`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expected_authorization_version: 1 }) }, env);
    expect(await revoked.json()).toEqual({ disconnected: true });
    expect(revocations()).toHaveLength(0);
  });
});

describe('explicit app-owned Calendar event writes (#724)', () => {
  const eventId = 'a'.repeat(64);
  const request = (grant_id: string, extra: Record<string, unknown> = {}) => ({ operation: 'event_upsert', grant_id, event_id: eventId, operation_id: 'schedule-1', summary: 'Interview', starts_at: now + 86_400_000, ends_at: now + 88_200_000, time_zone: 'Australia/Melbourne', location: 'Online', attendees: ['candidate@example.test','interviewer@example.test'], send_updates: 'all', create_meet: true, ...extra });
  async function setup() {
    db.sql.prepare("UPDATE app_connectors SET capabilities_json=? WHERE app_id='hiring'").run('["calendar.read","calendar.write"]');
    let event: Record<string, any> | null = null, writes = 0, dropResponse = false, writable = true;
    fetcher.mockImplementation(async (raw, init = {}) => {
      const url = new URL(raw);
      if (url.hostname === 'oauth2.googleapis.com') return Response.json({ access_token:'private-access',refresh_token:'private-refresh',expires_in:3600,scope:[...GOOGLE_CALENDAR_SCOPES,'https://www.googleapis.com/auth/calendar.events'].join(' ') });
      if (url.pathname.includes('/calendarList/')) return Response.json({ id:'team@example.test',summary:'Recruiting',accessRole:writable?'owner':'reader' });
      if (url.pathname.includes('/events')) {
        expect(new Headers(init.headers).get('Authorization')).toBe('Bearer private-access');
        if (!init.method || init.method === 'GET') return event ? Response.json(event) : Response.json({}, {status:404});
        if (init.method === 'POST' && event) return Response.json({}, {status:409});
        if (init.method === 'PATCH') expect(new Headers(init.headers).get('If-Match')).toBe(event?.etag);
        expect(url.searchParams.get('sendUpdates')).toBe('all');
        expect(url.searchParams.get('conferenceDataVersion')).toBe('1');
        event = { ...event, ...JSON.parse(init.body as string), id:eventId, status:JSON.parse(init.body as string).status ?? 'confirmed', etag:`"${++writes}"`, htmlLink:'https://www.google.com/calendar/event?eid=synthetic', hangoutLink:'https://meet.google.com/abc-defg-hij' };
        if (dropResponse) {dropResponse=false;throw Error('network timeout after accepted');}
        return Response.json(event);
      }
      return provider(raw, init);
    });
    const connected = await connectApp('hiring', ['calendar.read','calendar.write']);
    return { ...connected, get:()=>event, set:(value:Record<string,any>|null)=>{event=value}, writes:()=>writes, loseWrite:()=>{writable=false}, drop:()=>{dropResponse=true} };
  }
  it('requests event write scope only after explicit consent and keeps read-only grants denied', async () => {
    const readOnly=await connectApp('hiring',['calendar.read']);
    expect(readOnly.url.searchParams.get('scope')?.split(' ')).not.toContain('https://www.googleapis.com/auth/calendar.events');
    expect(await call(request(readOnly.grant_id))).toMatchObject({error:'capability_not_granted'});
    const writable=await setup();
    expect(writable.url.searchParams.get('scope')?.split(' ')).toContain('https://www.googleapis.com/auth/calendar.events');
    expect(await call({operation:'event_status',grant_id:readOnly.grant_id,event_id:eventId})).toMatchObject({error:'reconnect_required'});
  });
  it('creates an event with private minimal data, reads it back, and retries without another invitation', async () => {
    const c=await setup(), input=request(c.grant_id);
    const created=await call(input);
    expect(created).toMatchObject({event_id:eventId,status:'confirmed',etag:'"1"',meet_link:'https://meet.google.com/abc-defg-hij'});
    expect(c.get()).toMatchObject({visibility:'private',guestsCanSeeOtherGuests:false,guestsCanInviteOthers:false,guestsCanModify:false,conferenceData:{createRequest:{requestId:eventId,conferenceSolutionKey:{type:'hangoutsMeet'}}}});
    expect(c.get()).not.toHaveProperty('description');
    expect(JSON.stringify(created)).not.toContain('pas_owner');
    expect(await call(input)).toEqual(created);expect(c.writes()).toBe(1);
    expect(await call({...input,summary:'Changed under same operation',expected_etag:'"1"'})).toMatchObject({error:'operation_conflict'});
    expect(await call({operation:'event_status',grant_id:c.grant_id,event_id:eventId})).toEqual(created);
  });
  it('reschedules with etag and cancels idempotently; stale writes cannot overwrite a later change', async () => {
    const c=await setup(), input=request(c.grant_id);await call(input);
    const change=request(c.grant_id,{operation_id:'schedule-2',starts_at:now+2*86_400_000,ends_at:now+2*86_400_000+1_800_000});
    expect(await call(change)).toMatchObject({error:'event_changed'});
    const updated=await call({...change,expected_etag:'"1"'});expect(updated).toMatchObject({etag:'"2"'});
    expect(await call({...input,expected_etag:'"1"'})).toMatchObject({error:'event_changed'});
    const cancel={operation:'event_cancel',grant_id:c.grant_id,event_id:eventId,operation_id:'cancel-1',send_updates:'all',expected_etag:'"2"'};
    expect(await call(cancel)).toMatchObject({status:'cancelled',etag:'"3"'});
    c.set({id:eventId,status:'cancelled'}); // Google cancellation tombstones need not keep private properties.
    expect(await call(cancel)).toMatchObject({status:'cancelled'});expect(c.writes()).toBe(3);
    expect(await call({operation:'event_status',grant_id:c.grant_id,event_id:eventId})).toMatchObject({status:'cancelled'});
    expect(await call(change)).toMatchObject({error:'event_cancelled'});
  });
  it('reconciles Meet completion and omitted false defaults using the last successful content, preserving RSVPs (#732)', async () => {
    const c = await setup(), input = request(c.grant_id);
    await call(input);
    const completed = structuredClone(c.get()!);
    completed.etag = '"meet-finished"';
    completed.conferenceData.createRequest.status = { statusCode: 'success' };
    completed.attendees[0].responseStatus = 'accepted';
    delete completed.guestsCanModify; // Google omits this documented false default.
    c.set(completed);
    expect(await call({ ...input, operation_id: 'no-op-readback' })).toMatchObject({ status: 'confirmed', etag: '"meet-finished"' });
    expect(c.writes()).toBe(1);
    const change = request(c.grant_id, { operation_id: 'schedule-after-meet', starts_at: now + 2 * 86_400_000, ends_at: now + 2 * 86_400_000 + 1_800_000, expected_etag: '"1"', expected_event: input });
    expect(await call(change)).toMatchObject({ status: 'confirmed', etag: '"2"' });
    expect(c.get()!.attendees[0].responseStatus).toBe('accepted');
    const rsvp = structuredClone(c.get()!); rsvp.etag = '"rsvp-update"'; rsvp.attendees[1].responseStatus = 'declined'; c.set(rsvp);
    expect(await call({ operation: 'event_cancel', grant_id: c.grant_id, event_id: eventId, operation_id: 'cancel-after-rsvp', send_updates: 'all', expected_etag: '"2"', expected_event: change })).toMatchObject({ status: 'cancelled' });
    expect(c.writes()).toBe(3);
  });
  it('a stale version can never reconcile a changed booking or privacy setting (#732)', async () => {
    const c = await setup(), input = request(c.grant_id); await call(input);
    const original = structuredClone(c.get()!);
    const changes = [
      { summary: 'Human changed title' }, { location: 'Human changed place' },
      { start: { dateTime: new Date(now + 3 * 86_400_000).toISOString(), timeZone: 'Australia/Melbourne' } },
      { attendees: [{ email: 'different@example.test' }] }, { visibility: 'public' },
      { guestsCanSeeOtherGuests: true }, { guestsCanSeeOtherGuests: undefined },
      { guestsCanInviteOthers: true }, { guestsCanInviteOthers: undefined }, { guestsCanModify: true }, { guestsCanModify: null },
    ];
    const change = request(c.grant_id, { operation_id: 'changed-booking', starts_at: now + 2 * 86_400_000, ends_at: now + 2 * 86_400_000 + 1_800_000, expected_etag: '"1"', expected_event: input });
    for (const external of changes) {
      c.set({ ...structuredClone(original), ...external, etag: '"outside-change"' });
      expect(await call(change)).toMatchObject({ error: 'event_changed' });
      expect(await call({ operation: 'event_cancel', grant_id: c.grant_id, event_id: eventId, operation_id: 'cancel-conflict', send_updates: 'all', expected_etag: '"1"', expected_event: input })).toMatchObject({ error: 'event_changed' });
    }
    c.set({ ...original, etag: '"provider-only"' });
    for (const expected_event of [undefined, [], {}, { ...input, location: 'Forged baseline' }]) expect(await call({ ...change, expected_event })).toMatchObject({ error: 'event_changed' });
    c.set(original);
    expect(await call({ ...change, expected_event: { ...input, location: 'Forged baseline' } })).toMatchObject({ error: 'event_changed' });
    expect(c.writes()).toBe(1);
  });
  it('reconciles an accepted create after a lost response without a second send', async () => {
    const c=await setup();c.drop();const input=request(c.grant_id);
    expect(await call(input)).toMatchObject({event_id:eventId,status:'confirmed'});
    expect(await call(input)).toMatchObject({status:'confirmed'});expect(c.writes()).toBe(1);
  });
  it('cannot overwrite another app’s event, use another app’s grant, or use a revoked grant', async () => {
    const c=await setup();c.set({id:eventId,status:'confirmed',etag:'"external"',summary:'Unrelated event'});
    expect(await call(request(c.grant_id))).toMatchObject({error:'event_not_owned'});expect(c.writes()).toBe(0);
    expect(await call(request(c.grant_id),'other')).toMatchObject({error:'reconnect_required'});
    await call({operation:'revoke_grant',grant_id:c.grant_id});
    expect(await call(request(c.grant_id))).toMatchObject({error:'reconnect_required'});
  });
  it('notices calendar write permission loss and rejects malformed payloads before sending', async () => {
    const c=await setup();c.loseWrite();expect(await call(request(c.grant_id))).toMatchObject({error:'calendar_not_writable'});
    for(const invalid of [{event_id:'not-hex'}, {operation_id:''}, {summary:'x\nprivate'}, {starts_at:-1}, {ends_at:now}, {time_zone:'Invalid/Nowhere'}, {attendees:['bad']}, {attendees:['x@example.test','x@example.test']}, {create_meet:'yes'}, {send_updates:'externalOnly'}]) {
      expect(await call(request(c.grant_id,invalid))).toHaveProperty('error');
    }
    expect(c.writes()).toBe(0);
  });
  it('write calendar selection excludes read-only calendars and refuses a read-only grant', async()=>{
    const c=await setup();
    fetcher.mockImplementation(async (raw,init={})=>new URL(raw).pathname.endsWith('/calendarList') ? Response.json({items:[{id:'read@example.test',accessRole:'reader'},{id:'team@example.test',accessRole:'writer'}]}) : provider(raw,init));
    expect(await call({operation:'calendars'})).toMatchObject({calendars:[{id:'team@example.test',writable:true}]});
    fetcher.mockImplementation(async(raw,init={})=>new URL(raw).pathname.includes('/calendarList/') ? Response.json({id:'read@example.test',accessRole:'reader'}) : provider(raw,init));
    expect(await call({operation:'grant',calendar_id:'read@example.test'})).toMatchObject({error:'google_forbidden'});
    expect(c.writes()).toBe(0);
  });
  it('includes hidden shared writable calendars across picker pages without admitting read-only access (#726)', async () => {
    const c = await setup();
    const pages: URL[] = [];
    fetcher.mockImplementation(async (raw, init = {}) => {
      const url = new URL(raw);
      if (!url.pathname.endsWith('/calendarList')) return provider(raw, init);
      pages.push(url);
      const hidden = url.searchParams.get('showHidden') === 'true';
      if (!url.searchParams.get('pageToken')) return Response.json({
        items: [{ id: 'team@example.test', accessRole: 'writer' }, ...(hidden ? [{ id: 'hidden-read@example.test', accessRole: 'reader' }] : [])],
        nextPageToken: 'shared-page',
      });
      return Response.json({ items: hidden ? [
        { id: 'betabuilders@example.test', summary: 'BetaBuilders', accessRole: 'owner', hidden: true },
        { id: 'shared-writer@example.test', summary: 'Shared interviews', accessRole: 'writer', hidden: true },
        { id: 'busy-only@example.test', accessRole: 'freeBusyReader', hidden: true },
      ] : [] });
    });
    const first = await call({ operation: 'calendars' });
    expect(first).toMatchObject({ calendars: [{ id: 'team@example.test', writable: true }], next_page_token: 'shared-page' });
    expect(await call({ operation: 'calendars', page_token: first.next_page_token })).toMatchObject({ calendars: [
      { id: 'betabuilders@example.test', name: 'BetaBuilders', writable: true },
      { id: 'shared-writer@example.test', name: 'Shared interviews', writable: true },
    ] });
    expect(pages.map(url => url.searchParams.get('showHidden'))).toEqual(['true', 'true']);
    expect(pages.map(url => url.searchParams.get('pageToken'))).toEqual(['', 'shared-page']);
    expect(c.writes()).toBe(0);
  });
});

describe('app-context Google booking identities (#733)', () => {
  const key='brand:org:bb', otherKey='brand:org:other';
  async function scopedConnect(context_key=key, email='booking@example.test', subject='987654') {
    const start=await call({operation:'start',callback_path:'/callback',return_to:'/settings',context_key,email_hint:email});
    expect(start.authorization_url).toBeTypeOf('string');
    const state=new URL(start.authorization_url as string).searchParams.get('state')!;
    const accepted=await approve(state);
    expect(accepted.url.searchParams.get('login_hint')).toBe(email);
    fetcher.mockImplementation(async (raw:URL|string,init?:RequestInit)=>new URL(raw).pathname.endsWith('/userinfo')?Response.json({sub:subject,email,email_verified:true}):provider(raw,init));
    expect(await call({operation:'complete',state,code:'context-code'})).toMatchObject({email});
    return state;
  }
  async function scopedGrant(context_key=key) {
    const g=await call({operation:'grant',context_key,calendar_id:'team@example.test'});
    expect(g.grant_id).toBeTypeOf('string');return g.grant_id as string;
  }
  it('connects a separate Google identity without replacing shared credentials or other app/brand grants',async()=>{
    const sharedGrant=await grant();
    const before=db.sql.prepare('SELECT * FROM google_calendar_accounts WHERE user_id=?').get(USER);
    await scopedConnect();const own=await scopedGrant();
    await scopedConnect(otherKey,'another@example.test','777777');const other=await scopedGrant(otherKey);
    expect(db.sql.prepare('SELECT * FROM google_calendar_accounts WHERE user_id=?').get(USER)).toEqual(before);
    expect(await call({operation:'grant_status',grant_id:sharedGrant})).toMatchObject({user_id:USER,account_email:'organizer@example.test'});
    // Existing saved brand selections keep their exact legacy identity until the owner saves a context grant.
    const legacy=await call({operation:'grant_status',grant_id:sharedGrant,expected_context:key});
    expect(legacy).toMatchObject({user_id:USER,account_email:'organizer@example.test'});expect(legacy).not.toHaveProperty('context_key');
    const anotherLegacy=await call({operation:'grant',calendar_id:'team@example.test'});
    expect(await call({operation:'revoke_grant',grant_id:anotherLegacy.grant_id,expected_context:key})).toEqual({revoked:true});
    expect(await call({operation:'grant_status',grant_id:own,expected_context:key})).toMatchObject({user_id:USER,account_email:'booking@example.test',context_key:key});
    expect(await call({operation:'grant_status',grant_id:own})).toMatchObject({error:'context_mismatch'});
    expect(await call({operation:'grant_status',grant_id:own,expected_context:otherKey})).toMatchObject({error:'context_mismatch'});
    expect(await call({operation:'grant_status',grant_id:own,expected_context:key},'other')).toMatchObject({error:'reconnect_required'});
    expect(await call({operation:'grant_status',grant_id:other,expected_context:otherKey})).toHaveProperty('grant_id');
    expect(await call({operation:'status',context_key:key},'other')).toMatchObject({connected:false});
  });
  it('creates events using the scoped credential and rejects a different brand before provider access',async()=>{
    await connect();
    db.sql.prepare("UPDATE app_connectors SET capabilities_json=? WHERE app_id='hiring'").run('["calendar.read","calendar.write"]');
    const start=await call({operation:'start',callback_path:'/callback',return_to:'/settings',context_key:key,email_hint:'booking@example.test'});
    const state=new URL(start.authorization_url as string).searchParams.get('state')!;
    await approve(state,['calendar.read','calendar.write']);
    const eventId='f'.repeat(64);let event:Record<string,unknown>|null=null,writes=0;
    fetcher.mockImplementation(async(raw:URL|string,init:RequestInit={})=>{
      const u=new URL(raw);
      if(u.hostname==='oauth2.googleapis.com') return Response.json({access_token:'booking-access',refresh_token:'booking-refresh',expires_in:3600,scope:[...GOOGLE_CALENDAR_SCOPES,'https://www.googleapis.com/auth/calendar.events'].join(' ')});
      if(u.pathname.endsWith('/userinfo')) return Response.json({sub:'987654',email:'booking@example.test',email_verified:true});
      expect(new Headers(init.headers).get('Authorization')).toBe('Bearer booking-access');
      if(u.pathname.includes('/calendarList/')) return Response.json({id:'team@example.test',summary:'Recruiting',accessRole:'owner'});
      if(u.pathname.includes('/events')) {
        if(!init.method||init.method==='GET') return event?Response.json(event):Response.json({},{status:404});
        writes++;event={...JSON.parse(init.body as string),id:eventId,status:'confirmed',etag:'"context-1"',creator:{email:'booking@example.test'},organizer:{email:'team@example.test'}};
        return Response.json(event);
      }
      throw Error('unexpected provider URL');
    });
    expect(await call({operation:'complete',state,code:'booking-code'})).toMatchObject({email:'booking@example.test'});
    const g=await scopedGrant(), input={operation:'event_upsert',grant_id:g,event_id:eventId,operation_id:'booking-1',summary:'Interview',starts_at:now+86400000,ends_at:now+88200000,time_zone:'UTC',location:'Online',attendees:['candidate@example.test','interviewer@example.test'],send_updates:'all'};
    const before=fetcher.mock.calls.length;
    expect(await call({...input,expected_context:otherKey})).toMatchObject({error:'context_mismatch'});
    expect(fetcher.mock.calls.length).toBe(before);expect(writes).toBe(0);
    expect(await call({...input,expected_context:key})).toMatchObject({event_id:eventId,status:'confirmed'});
    expect(writes).toBe(1);expect(event).toMatchObject({creator:{email:'booking@example.test'},visibility:'private',guestsCanSeeOtherGuests:false,guestsCanInviteOthers:false,guestsCanModify:false});
    expect(await call({operation:'status'})).toMatchObject({email:'organizer@example.test'});
  });
  it('revokes only the matching context grant and clears rejected refresh credentials',async()=>{
    await scopedConnect();const g=await scopedGrant();
    expect(await call({operation:'revoke_grant',grant_id:g,expected_context:otherKey})).toMatchObject({error:'context_mismatch'});
    expect(await call({operation:'grant_status',grant_id:g,expected_context:key})).toHaveProperty('grant_id');
    const another=await scopedGrant();
    expect(await call({operation:'revoke_grant',grant_id:another,expected_context:key})).toEqual({revoked:true});
    expect(await call({operation:'grant_status',grant_id:another,expected_context:key})).toHaveProperty('error');
    vi.setSystemTime(now+3_600_000);
    fetcher.mockImplementation(async()=>Response.json({error:'invalid_grant'},{status:400}));
    expect(await call({operation:'events',grant_id:g,expected_context:key})).toMatchObject({error:'google_auth'});
    expect(db.sql.prepare('SELECT status,credential_ct FROM google_calendar_context_accounts').get()).toEqual({status:'disconnected',credential_ct:null});
    expect(db.sql.prepare('SELECT COUNT(*) AS n FROM google_calendar_context_grants').get()!.n).toBe(0);
  });
  it('requires personal consent, exact email confirmation and one-use context callbacks',async()=>{
    const start=await call({operation:'start',callback_path:'/callback',return_to:'/settings',context_key:key,email_hint:'booking@example.test'});
    const state=new URL(start.authorization_url as string).searchParams.get('state')!;
    expect(await call({operation:'complete',state,code:'code'})).toMatchObject({error:'platform_consent_required'});
    expect(fetcher).not.toHaveBeenCalled();await approve(state);
    expect(await call({operation:'complete',state,code:'code'})).toMatchObject({error:'booking_account_mismatch'});
    expect(await call({operation:'complete',state,code:'code'})).toMatchObject({error:'expired_or_used_callback'});
    expect(await call({operation:'status',context_key:key})).toMatchObject({connected:false});
  });
  it('preserves context grants when shared Google is disconnected and preserves shared access on context disconnect',async()=>{
    const shared=await grant();await scopedConnect();const g=await scopedGrant();
    expect(await call({operation:'disconnect_account',expected_version:1})).toMatchObject({disconnected:true});
    expect(await call({operation:'grant_status',grant_id:g,expected_context:key})).toHaveProperty('grant_id');
    expect(await call({operation:'grant_status',grant_id:shared})).toHaveProperty('error');
    expect(await call({operation:'disconnect_app',context_key:key,expected_version:1})).toMatchObject({disconnected:true});
    expect(await call({operation:'grant_status',grant_id:g,expected_context:key})).toHaveProperty('error');
  });
  it('does not revoke Google while another context or shared credential uses that Google subject',async()=>{
    const shared=await grant();await scopedConnect(key,'organizer@example.test','123456');const scoped=await scopedGrant();
    expect(await call({operation:'disconnect_app',context_key:key,expected_version:1})).toMatchObject({disconnected:true,provider_revoked:false});
    expect(requests.some(u=>u.pathname==='/revoke')).toBe(false);
    expect(await call({operation:'grant_status',grant_id:scoped,expected_context:key})).toMatchObject({error:'reconnect_required'});
    expect(await call({operation:'grant_status',grant_id:shared,expected_context:key})).toMatchObject({account_email:'organizer@example.test'});
    expect(await call({operation:'status'})).toMatchObject({connected:true});
  });
  it.each(['contract','publisher','deletion'])('erases context credentials and grants after %s lifecycle change',async change=>{
    await scopedConnect();const g=await scopedGrant();
    if(change==='contract') db.sql.exec("UPDATE app_connectors SET contract_hash='next' WHERE app_id='hiring'");
    else if(change==='publisher') db.sql.exec("UPDATE apps SET creator_id='gh:2' WHERE id='hiring'");
    else await deleteAppAccount();
    expect(db.sql.prepare('SELECT COUNT(*) AS n FROM google_calendar_context_accounts').get()!.n).toBe(0);
    expect(db.sql.prepare('SELECT COUNT(*) AS n FROM google_calendar_context_grants').get()!.n).toBe(0);
    expect(await call({operation:'grant_status',grant_id:g,expected_context:key})).toHaveProperty('error');
  });
  it('erases old context grants on reconsent without touching shared or other brand grants',async()=>{
    const shared=await grant();await scopedConnect();const old=await scopedGrant();
    await scopedConnect(otherKey,'another@example.test','777777');const other=await scopedGrant(otherKey);
    await scopedConnect();
    expect(db.sql.prepare('SELECT COUNT(*) AS n FROM google_calendar_context_grants WHERE id=?').get(old)!.n).toBe(0);
    expect(await call({operation:'grant_status',grant_id:old,expected_context:key})).toMatchObject({error:'reconnect_required'});
    expect(await call({operation:'grant_status',grant_id:other,expected_context:otherKey})).toHaveProperty('grant_id');
    expect(await call({operation:'grant_status',grant_id:shared,expected_context:key})).toHaveProperty('grant_id');
  });
  it('requires fresh consent after app-ID rename and keeps the shared identity intact',async()=>{
    const shared=await grant();await scopedConnect();const scoped=await scopedGrant();
    db.sql.exec("UPDATE google_calendar_context_accounts SET app_id='other' WHERE app_id='hiring'");
    expect(db.sql.prepare('SELECT app_id,status,credential_ct,version FROM google_calendar_context_accounts').get()).toEqual({app_id:'other',status:'disconnected',credential_ct:null,version:2});
    expect(db.sql.prepare('SELECT COUNT(*) AS n FROM google_calendar_context_grants').get()!.n).toBe(0);
    expect(db.sql.prepare('SELECT COUNT(*) AS n FROM google_calendar_context_oauth_states').get()!.n).toBe(0);
    expect(await call({operation:'grant_status',grant_id:scoped,expected_context:key})).toMatchObject({error:'reconnect_required'});
    expect(await call({operation:'grant_status',grant_id:shared,expected_context:key})).toMatchObject({account_email:'organizer@example.test'});
    expect(await call({operation:'status',context_key:key},'other')).toMatchObject({connected:false});
  });
  it('refreshes context credentials without overwriting the shared account',async()=>{
    await connect();const before=db.sql.prepare('SELECT * FROM google_calendar_accounts').get();
    await scopedConnect();const g=await scopedGrant();
    vi.setSystemTime(now+3_600_000);
    expect(await call({operation:'events',grant_id:g,expected_context:key})).toHaveProperty('items');
    expect(db.sql.prepare('SELECT credential_revision FROM google_calendar_context_accounts').get()!.credential_revision).toBe(2);
    expect(db.sql.prepare('SELECT * FROM google_calendar_accounts').get()).toEqual(before);
  });
});
