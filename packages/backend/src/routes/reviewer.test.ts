import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { verifySession } from '@proappstore/build-core';
import { authRoutes } from './auth.js';
import { nativeAuthRoutes } from './native-auth.js';
import { nativeRoutes } from './native.js';
import { nativeHash } from '../lib/native-companion.js';
import { HttpError } from '../lib/auth.js';
import { REVIEW_MODE_COOKIE, reviewerPasswordHash } from '../lib/reviewer.js';
import { sqliteD1 } from '../sqlite-d1.js';
import { makeEnv, TEST_SK } from '../test-helpers.js';
import type { Env } from '../types.js';

/** #713: store reviewer sign-in (ported from FAS 96f00abd), through the real auth and native pairing routes. */
const app = new Hono<{ Bindings: Env }>();
app.route('/v1', authRoutes); app.route('/v1', nativeAuthRoutes); app.route('/v1', nativeRoutes);
app.onError((e, c) => c.json({ error: e.message }, (e instanceof HttpError ? e.status : 500) as 400));

const API = 'https://api.proappstore.online';
const PASSWORD = 'test-only-password-not-a-production-secret-123456';
const RUN = 'https://run.proappstore.online/';
const COOKIE_STATE = '__Host-pas_oauth_state';
let config: string;
let db: ReturnType<typeof sqliteD1>, env: Env;
const req = (path: string, init?: RequestInit) => app.request(new URL(path, API), init, env);

async function start(query = new URLSearchParams({ app_id: 'run', return_to: RUN })) {
  const response = await req(`/v1/auth/reviewer/start?${query}`);
  expect(response.status).toBe(200);
  const html = await response.text();
  return { response, html, cookie: response.headers.get('set-cookie')!.split(';')[0]!, state: html.match(/name="state" value="([^"]+)"/)![1]! };
}
const login = (flow: Awaited<ReturnType<typeof start>>, fields = {}, headers: Record<string, string> = {}) =>
  req('/v1/auth/reviewer/login', {
    method: 'POST',
    headers: { Origin: API, Cookie: flow.cookie, 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams({ state: flow.state, username: 'google-review', password: PASSWORD, ...fields }),
  });
const tokenFrom = (response: Response) => new URLSearchParams(new URL(response.headers.get('location')!).hash.slice(1)).get('pas_session')!;
const me = (token: string) => req('/v1/auth/me', { headers: { Authorization: `Bearer ${token}` } });

beforeAll(async () => {
  const salt = '1'.repeat(64);
  const hash = await reviewerPasswordHash(PASSWORD, salt);
  config = JSON.stringify({ 'apple-review': { salt, hash, enabled: true }, 'google-review': { salt, hash, enabled: true } });
});
beforeEach(() => {
  db = sqliteD1();
  env = makeEnv({ DB: db, APP_BASE: API, GITHUB_CLIENT_ID: 'test', REVIEWER_ACCOUNTS: config }) as Env;
});

describe('store reviewer access (#713)', () => {
  it('is absent until configured, and refuses malformed configuration and external return URLs', async () => {
    for (const value of [undefined, '{', '{}', '{"google-review":{"enabled":true}}']) {
      if (value === undefined) delete env.REVIEWER_ACCOUNTS; else env.REVIEWER_ACCOUNTS = value;
      expect((await req('/v1/auth/reviewer/start')).status).toBe(404);
      expect((await req('/v1/auth/reviewer/login', { method: 'POST' })).status).toBe(404);
    }
    env.REVIEWER_ACCOUNTS = config;
    expect((await req('/v1/auth/reviewer/start?app_id=run&return_to=https://evil.example')).status).toBe(400);
  });

  it('signs in with the right password as a plain user, creating only the dedicated identity', async () => {
    const flow = await start();
    expect(flow.response.headers.get('cache-control')).toBe('no-store');
    expect(flow.response.headers.get('content-security-policy')).toContain("form-action 'self'");
    expect(flow.html).not.toContain(PASSWORD);
    const response = await login(flow);
    expect(response.status).toBe(302);
    const cookies = response.headers.getSetCookie();
    expect(cookies.some((c) => c.startsWith(`${REVIEW_MODE_COOKIE}=1;`) && c.includes('HttpOnly'))).toBe(true);
    expect(cookies.some((c) => c.startsWith(`${COOKIE_STATE}=`) && c.includes('Max-Age=0'))).toBe(true);
    const claims = await verifySession(tokenFrom(response), TEST_SK);
    expect(claims).toMatchObject({ uid: 'review:google', roles: ['user'], auth_method: 'reviewer' });
    expect(db.sql.prepare('SELECT id, provider, email FROM users').all()).toEqual([{ id: 'review:google', provider: 'reviewer', email: null }]);
    expect((await me(tokenFrom(response))).status).toBe(200);
    expect((await login(await start(), { username: 'apple-review' })).status).toBe(302);
    expect(db.sql.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 2 });
  });

  it('never elevates the role, even for a first-party destination', async () => {
    const flow = await start(new URLSearchParams({ return_to: 'https://console.proappstore.online/' }));
    const claims = await verifySession(tokenFrom(await login(flow)), TEST_SK);
    expect(claims?.roles).toEqual(['user']);
  });

  it('rejects wrong passwords, unknown identities, cross-site posts, replayed and foreign state', async () => {
    const flow = await start();
    expect((await login(flow, { password: `${PASSWORD}x` })).status).toBe(401);
    expect((await login(flow, { username: 'serge-ivo' })).status).toBe(401);
    expect((await login(flow, {}, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await login(flow, {}, { Cookie: '' })).status).toBe(400); // not the browser that started it
    expect((await login(flow, { password: 'x'.repeat(5000) })).status).toBe(413);
    // An OAuth-style state (no reviewer marker), even with a matching cookie, is not a reviewer flow.
    const oauth = btoa(JSON.stringify({ r: RUN, m: 'fragment', n: 'x', a: 'run' })).replace(/=+$/, '');
    expect((await login({ ...flow, cookie: `${COOKIE_STATE}=${oauth}`, state: oauth })).status).toBe(400);
    expect(db.sql.prepare('SELECT * FROM users').all()).toEqual([]);
    expect((await login(flow)).status).toBe(302);
    expect((await login(flow)).status).toBe(400); // single-use: the state cookie was consumed
  });

  it('rejects a disabled account and revokes its web sessions', async () => {
    const flow = await start();
    const token = tokenFrom(await login(await start()));
    expect((await me(token)).status).toBe(200);
    env.REVIEWER_ACCOUNTS = JSON.stringify({ ...JSON.parse(config), 'google-review': { ...JSON.parse(config)['google-review'], enabled: false } });
    expect((await login(flow)).status).toBe(401);
    expect((await me(token)).status).toBe(401);
    expect(db.sql.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 });
    expect((await login(flow, { username: 'apple-review' })).status).toBe(302); // the other identity is unaffected
  });

  it('rate-limits per IP across requests without locking out reviewers on another network', async () => {
    const flow = await start();
    for (let i = 0; i < 20; i++) expect((await login(flow, { password: 'wrong' })).status).toBe(401);
    const blocked = await login(flow);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('900');
    expect((await login(flow, {}, { 'cf-connecting-ip': '192.0.2.2' })).status).toBe(302);
  });

  it('uses the review-mode cookie only as a chooser, preserving the app return', async () => {
    const query = 'app_id=run&return_to=https%3A%2F%2Frun.proappstore.online%2F';
    const headers = { Cookie: `${REVIEW_MODE_COOKIE}=1` };
    const choice = await req(`/v1/auth/github/start?${query}`, { headers });
    expect(choice.headers.get('location')).toBe(`${API}/v1/auth/reviewer/start?${query}`);
    const normal = await req(`/v1/auth/github/start?${query}&reviewer_mode=off`, { headers });
    expect(normal.headers.get('location')).toMatch(/^https:\/\/github.com\/login\/oauth\/authorize/);
    expect(normal.headers.getSetCookie().some((c) => c.startsWith(`${REVIEW_MODE_COOKIE}=`) && c.includes('Max-Age=0'))).toBe(true);
    // Without the cookie, normal sign-in is untouched.
    expect((await req(`/v1/auth/github/start?${query}`)).headers.get('location')).toMatch(/^https:\/\/github.com\//);
    expect(db.sql.prepare('SELECT * FROM users').all()).toEqual([]);
  });

  it('pairs through real native PKCE and approval, then disables native and web access', async () => {
    const verifier = 'b'.repeat(64);
    const pairing = await req('/v1/native/auth/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Review phone', challenge: await nativeHash(verifier) }),
    });
    const { id, authorizationUrl } = (await pairing.json()) as { id: string; authorizationUrl: string };
    const authorize = await req(authorizationUrl);
    const pairingCookie = authorize.headers.get('set-cookie')!.split(';')[0]!;
    const html = await authorize.text();
    expect(html).toContain('Reviewer sign-in');
    const reviewUrl = new URL(html.match(/href="([^"]+reviewer\/start[^"]+)"/)![1]!.replaceAll('&amp;', '&'));
    const response = await login(await start(reviewUrl.searchParams));
    expect(response.status).toBe(302);
    const callback = await req(response.headers.get('location')!, { headers: { Cookie: pairingCookie } });
    expect(callback.status).toBe(200);
    const nonce = (await callback.text()).match(/name="nonce" value="([^"]+)"/)![1]!;
    const approve = await req('/v1/native/auth/approve', {
      method: 'POST',
      headers: { Origin: API, Cookie: pairingCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ nonce }),
    });
    expect(approve.status).toBe(200);
    const complete = await req('/v1/native/auth/complete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, verifier }),
    });
    expect(complete.status).toBe(200);
    const { token } = (await complete.json()) as { token: string };
    const native = () => req('/v1/native/me', { headers: { Authorization: `Bearer ${token}` } });
    expect((await native()).status).toBe(200);
    const webToken = tokenFrom(await login(await start()));
    env.REVIEWER_ACCOUNTS = '{}';
    expect((await native()).status).toBe(401);
    expect((await me(webToken)).status).toBe(401);
  });

  it('hides the reviewer choice on the pairing page until configured', async () => {
    delete env.REVIEWER_ACCOUNTS;
    const pairing = await req('/v1/native/auth/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Phone', challenge: await nativeHash('b'.repeat(64)) }),
    });
    const { authorizationUrl } = (await pairing.json()) as { authorizationUrl: string };
    expect(await (await req(authorizationUrl)).text()).not.toContain('Reviewer sign-in');
  });
});
