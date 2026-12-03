import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../index.js';
import { forgetAppVisibility } from '../lib/visibility.js';
import { testToken, makeEnv } from '../test-helpers.js';
import { WorkerCallError } from '../lib/app-worker-calls.js';
import { MAX_PUBLISHERS_PER_ROOM } from './video.js';
import type { Env } from '../types.js';

// #712: admission, publish permission, session binding and the SFU proxy. The authorize/publish actions are
// stubbed at queryAsUser; the SFU is a mocked fetch; D1 is a small in-memory stand-in for the three video queries.
const allowed = new Set<string>();
vi.mock('../lib/app-worker-calls.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/app-worker-calls.js')>();
  return {
    ...real,
    queryAsUser: vi.fn(async (_env: Env, _app: string, action: string, _params: unknown, user: { id: string }) => {
      if (action === 'broken') throw new WorkerCallError('Unavailable', 'data worker down');
      return allowed.has(`${action}:${user.id}`) ? [{ ok: 1 }] : [];
    }),
  };
});

interface Row { session_id: string; app_id: string; room_id: string; user_id: string; role: string; created_at: number; closed_at: number | null }

function fakeDb(rules: Array<{ prefix: string; authorize: string; publish: string | null }>) {
  const rows: Row[] = [];
  const stmt = (sql: string) => ({
    bind: (...b: unknown[]) => ({
      first: async () => {
        if (sql.includes('FROM app_visibility')) return null;
        if (sql.startsWith('SELECT role FROM app_video_sessions')) {
          const [id, app, room, user, since] = b as [string, string, string, string, number];
          const r = rows.find((x) => x.session_id === id && x.app_id === app && x.room_id === room && x.user_id === user && x.closed_at === null && x.created_at > since);
          return r ? { role: r.role } : null;
        }
        return null;
      },
      all: async () => {
        if (sql.includes('FROM app_room_rules')) return { results: rules };
        if (sql.startsWith('SELECT session_id FROM app_video_sessions')) {
          const [app, room, since, ...ids] = b as [string, string, number, ...string[]];
          return { results: rows.filter((x) => x.app_id === app && x.room_id === room && x.role === 'publish' && x.closed_at === null && x.created_at > since && ids.includes(x.session_id)).map((x) => ({ session_id: x.session_id })) };
        }
        return { results: [] };
      },
      run: async () => {
        if (sql.startsWith('INSERT INTO app_video_sessions')) {
          const [id, app, room, user, role, at, since, cap] = b as [string, string, string, string, string, number, number, number];
          const open = rows.filter((x) => x.app_id === app && x.room_id === room && x.role === 'publish' && x.closed_at === null && x.created_at > since).length;
          if (role === 'publish' && open >= cap) return { meta: { changes: 0 } };
          rows.push({ session_id: id, app_id: app, room_id: room, user_id: user, role, created_at: at, closed_at: null });
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith('UPDATE app_video_sessions')) {
          let n = 0;
          if (sql.includes('role = ?')) {
            const [at, app, room, user, role] = b as [number, string, string, string, string];
            for (const r of rows) if (r.app_id === app && r.room_id === room && r.user_id === user && r.role === role && r.closed_at === null) { r.closed_at = at; n++; }
          } else {
            const [at, id, app, room, user] = b as [number, string, string, string, string];
            for (const r of rows) if (r.session_id === id && r.app_id === app && r.room_id === room && r.user_id === user && r.closed_at === null) { r.closed_at = at; n++; }
          }
          return { meta: { changes: n } };
        }
        return { meta: { changes: 0 } };
      },
    }),
  });
  return { db: { prepare: stmt } as unknown as D1Database, rows };
}

const SFU_ENV = { CF_REALTIME_APP_ID: 'rt-app', CF_REALTIME_APP_SECRET: 'rt-secret' };
const RULES = [{ prefix: 'show:', authorize: 'can_join', publish: 'can_publish' }, { prefix: 'chat:', authorize: 'can_join', publish: null }];
const BASE = 'https://api.proappstore.online/v1/apps/singles/video';

let sfuCalls: Array<{ url: string; method: string; auth: string | null; body: unknown }>;
let nextSession = 0;

beforeEach(() => {
  allowed.clear();
  sfuCalls = [];
  nextSession = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    sfuCalls.push({ url, method: init?.method ?? 'GET', auth: new Headers(init?.headers).get('Authorization'), body: init?.body ? JSON.parse(init.body as string) : undefined });
    if (url.includes('/sessions/new')) return Response.json({ sessionId: `sfu-session-${++nextSession}` });
    if (url.includes('/turn/keys/')) return Response.json({ iceServers: [{ urls: ['turn:t'], username: 'u', credential: 'c' }] }, { status: 201 });
    return Response.json({ tracks: [{ mid: '0' }], sessionDescription: { type: 'answer', sdp: 'v=0' } });
  }));
});
afterEach(() => { forgetAppVisibility(); vi.unstubAllGlobals(); });

async function call(env: Env, method: string, path: string, user: string, body?: unknown) {
  const token = await testToken(user);
  return app.request(`${BASE}${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, env);
}

function setup(extra: Record<string, unknown> = SFU_ENV) {
  const { db, rows } = fakeDb(RULES);
  return { env: makeEnv({ ...extra, DB: db }) as unknown as Env, rows };
}

const offer = { type: 'offer', sdp: 'v=0 offer' };

describe('video not configured', () => {
  it('answers 503 and never calls the SFU', async () => {
    const { env } = setup({});
    const res = await call(env, 'POST', '/chat:a/sessions', 'gh:1', { role: 'subscribe' });
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('video not configured');
    expect(sfuCalls).toEqual([]);
  });
});

describe('admission', () => {
  it('refuses a user the room\'s authorize action rejects with 403, before the SFU', async () => {
    const { env } = setup();
    const res = await call(env, 'POST', '/chat:a/sessions', 'gh:1', { role: 'subscribe' });
    expect(res.status).toBe(403);
    expect(sfuCalls).toEqual([]);
  });

  it('admits an authorized user and creates a session with the app secret server-side only', async () => {
    allowed.add('can_join:gh:1');
    const { env, rows } = setup();
    const res = await call(env, 'POST', '/chat:a/sessions', 'gh:1', { role: 'subscribe' });
    expect(res.status).toBe(200);
    const json = await res.json<{ sessionId: string; iceServers: unknown[] }>();
    expect(json.sessionId).toBe('sfu-session-1');
    expect(JSON.stringify(json)).not.toContain('rt-secret');
    expect(sfuCalls[0]).toMatchObject({ url: 'https://rtc.live.cloudflare.com/v1/apps/rt-app/sessions/new', method: 'POST', auth: 'Bearer rt-secret' });
    expect(rows[0]).toMatchObject({ app_id: 'singles', room_id: 'chat:a', user_id: 'gh:1', role: 'subscribe' });
  });

  it('answers a data-worker outage with an error, not a refusal', async () => {
    const { db } = fakeDb([{ prefix: 'x:', authorize: 'broken', publish: null }]);
    const env = makeEnv({ ...SFU_ENV, DB: db }) as unknown as Env;
    const res = await call(env, 'POST', '/x:a/sessions', 'gh:1', { role: 'subscribe' });
    expect(res.status).toBe(500);
  });

  it('requires a signed-in caller', async () => {
    const { env } = setup();
    const res = await app.request(`${BASE}/chat:a/sessions`, { method: 'POST', body: '{"role":"subscribe"}' }, env);
    expect(res.status).toBe(401);
  });
});

describe('publish permission', () => {
  it('refuses a publish session when the publish action rejects, and when the rule has none', async () => {
    allowed.add('can_join:gh:1');
    const { env } = setup();
    expect((await call(env, 'POST', '/show:a/sessions', 'gh:1', { role: 'publish' })).status).toBe(403);
    allowed.add('can_publish:gh:1');
    expect((await call(env, 'POST', '/chat:a/sessions', 'gh:1', { role: 'publish' })).status).toBe(403);
    expect(sfuCalls).toEqual([]);
  });

  it('lets a permitted user publish, and caps publishers per room', async () => {
    const { env } = setup();
    for (let i = 1; i <= MAX_PUBLISHERS_PER_ROOM + 1; i++) { allowed.add(`can_join:gh:${i}`); allowed.add(`can_publish:gh:${i}`); }
    for (let i = 1; i <= MAX_PUBLISHERS_PER_ROOM; i++) {
      expect((await call(env, 'POST', '/show:a/sessions', `gh:${i}`, { role: 'publish' })).status).toBe(200);
    }
    const over = await call(env, 'POST', '/show:a/sessions', `gh:${MAX_PUBLISHERS_PER_ROOM + 1}`, { role: 'publish' });
    expect(over.status).toBe(409);
    // Another room has its own slots; a publisher rejoining takes no second slot.
    expect((await call(env, 'POST', '/show:b/sessions', 'gh:5', { role: 'publish' })).status).toBe(200);
    expect((await call(env, 'POST', '/show:a/sessions', 'gh:1', { role: 'publish' })).status).toBe(200);
  });

  it('refuses local tracks on a subscribe session, and from a user whose publish permission was revoked', async () => {
    allowed.add('can_join:gh:1'); allowed.add('can_publish:gh:1');
    const { env } = setup();
    const sub = await (await call(env, 'POST', '/show:a/sessions', 'gh:1', { role: 'subscribe' })).json<{ sessionId: string }>();
    const local = { sessionDescription: offer, tracks: [{ location: 'local', mid: '0', trackName: 'cam' }] };
    expect((await call(env, 'POST', `/show:a/sessions/${sub.sessionId}/tracks/new`, 'gh:1', local)).status).toBe(403);
    const pub = await (await call(env, 'POST', '/show:a/sessions', 'gh:1', { role: 'publish' })).json<{ sessionId: string }>();
    expect((await call(env, 'POST', `/show:a/sessions/${pub.sessionId}/tracks/new`, 'gh:1', local)).status).toBe(200);
    allowed.delete('can_publish:gh:1');
    expect((await call(env, 'POST', `/show:a/sessions/${pub.sessionId}/tracks/new`, 'gh:1', local)).status).toBe(403);
  });
});

describe('session binding and the proxy', () => {
  async function twoUsers() {
    allowed.add('can_join:gh:1'); allowed.add('can_join:gh:2'); allowed.add('can_publish:gh:1');
    const s = setup({ ...SFU_ENV, CF_REALTIME_TURN_KEY_ID: 'turn-id', CF_REALTIME_TURN_KEY_TOKEN: 'turn-token' });
    const pub = await (await call(s.env, 'POST', '/show:a/sessions', 'gh:1', { role: 'publish' })).json<{ sessionId: string; iceServers: unknown[] }>();
    const sub = await (await call(s.env, 'POST', '/show:a/sessions', 'gh:2', { role: 'subscribe' })).json<{ sessionId: string }>();
    sfuCalls.length = 0;
    return { ...s, pub, sub };
  }

  it('returns TURN ice servers when a TURN key is configured, STUN otherwise', async () => {
    const { pub } = await twoUsers();
    expect(pub.iceServers).toEqual([{ urls: ['turn:t'], username: 'u', credential: 'c' }]);
    allowed.add('can_join:gh:3');
    const { env } = setup();
    const plain = await (await call(env, 'POST', '/chat:a/sessions', 'gh:3', { role: 'subscribe' })).json<{ iceServers: unknown[] }>();
    expect(plain.iceServers).toEqual([{ urls: ['stun:stun.cloudflare.com:3478'] }]);
  });

  it('refuses another user\'s session, another room\'s session, and a closed session', async () => {
    const { env, sub } = await twoUsers();
    const remote = { tracks: [{ location: 'remote', sessionId: 'sfu-session-1', trackName: 'cam' }] };
    expect((await call(env, 'POST', `/show:a/sessions/${sub.sessionId}/tracks/new`, 'gh:1', remote)).status).toBe(403);
    expect((await call(env, 'POST', `/show:b/sessions/${sub.sessionId}/tracks/new`, 'gh:2', remote)).status).toBe(403);
    expect((await call(env, 'PUT', `/show:a/sessions/${sub.sessionId}/renegotiate`, 'gh:1', { sessionDescription: { type: 'answer', sdp: 'x' } })).status).toBe(403);
    expect((await call(env, 'DELETE', `/show:a/sessions/${sub.sessionId}`, 'gh:2')).status).toBe(204);
    expect((await call(env, 'POST', `/show:a/sessions/${sub.sessionId}/tracks/new`, 'gh:2', remote)).status).toBe(403);
    expect(sfuCalls).toEqual([]);
  });

  it('proxies a subscription to a publisher in the room, whitelisting fields', async () => {
    const { env, sub, pub } = await twoUsers();
    const res = await call(env, 'POST', `/show:a/sessions/${sub.sessionId}/tracks/new`, 'gh:2', {
      tracks: [{ location: 'remote', sessionId: pub.sessionId, trackName: 'cam', simulcast: { preferredRid: 'q' }, extra: 1 }], rogue: true,
    });
    expect(res.status).toBe(200);
    expect(sfuCalls).toHaveLength(1);
    expect(sfuCalls[0]).toMatchObject({
      url: `https://rtc.live.cloudflare.com/v1/apps/rt-app/sessions/${sub.sessionId}/tracks/new`, method: 'POST', auth: 'Bearer rt-secret',
      body: { tracks: [{ location: 'remote', sessionId: pub.sessionId, trackName: 'cam', simulcast: { preferredRid: 'q', priorityOrdering: 'asciibetical', ridNotAvailable: 'asciibetical' } }] },
    });
    expect(sfuCalls[0]!.body).not.toHaveProperty('rogue');
  });

  it('refuses a remote track whose session is not a publisher of this room', async () => {
    const { env, sub, rows } = await twoUsers();
    const remote = (sessionId: string) => ({ tracks: [{ location: 'remote', sessionId, trackName: 'cam' }] });
    expect((await call(env, 'POST', `/show:a/sessions/${sub.sessionId}/tracks/new`, 'gh:2', remote('unknown-session-id'))).status).toBe(403);
    // A publisher of another room, and a subscriber session, are not pullable either.
    rows.push({ session_id: 'other-room-pub', app_id: 'singles', room_id: 'show:b', user_id: 'gh:9', role: 'publish', created_at: Date.now(), closed_at: null });
    expect((await call(env, 'POST', `/show:a/sessions/${sub.sessionId}/tracks/new`, 'gh:2', remote('other-room-pub'))).status).toBe(403);
    expect((await call(env, 'POST', `/show:a/sessions/${sub.sessionId}/tracks/new`, 'gh:2', remote(sub.sessionId))).status).toBe(403);
    expect(sfuCalls).toEqual([]);
  });

  it('proxies publish, renegotiate and close for the owner', async () => {
    const { env, pub } = await twoUsers();
    expect((await call(env, 'POST', `/show:a/sessions/${pub.sessionId}/tracks/new`, 'gh:1', { sessionDescription: offer, tracks: [{ location: 'local', mid: '0', trackName: 'cam' }] })).status).toBe(200);
    expect((await call(env, 'PUT', `/show:a/sessions/${pub.sessionId}/renegotiate`, 'gh:1', { sessionDescription: { type: 'answer', sdp: 'a' } })).status).toBe(200);
    expect((await call(env, 'PUT', `/show:a/sessions/${pub.sessionId}/tracks/close`, 'gh:1', { tracks: [{ mid: '0', x: 1 }], force: true })).status).toBe(200);
    expect(sfuCalls.map((c) => [c.method, c.url.split(`${pub.sessionId}`)[1]])).toEqual([['POST', '/tracks/new'], ['PUT', '/renegotiate'], ['PUT', '/tracks/close']]);
    expect(sfuCalls[2]!.body).toEqual({ tracks: [{ mid: '0' }], force: true });
  });

  it('rejects malformed bodies with 400 and reports an SFU failure as 502', async () => {
    const { env, sub } = await twoUsers();
    expect((await call(env, 'POST', `/show:a/sessions/${sub.sessionId}/tracks/new`, 'gh:2', { tracks: [] })).status).toBe(400);
    expect((await call(env, 'POST', '/show:a/sessions', 'gh:2', { role: 'admin' })).status).toBe(400);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));
    expect((await call(env, 'PUT', `/show:a/sessions/${sub.sessionId}/renegotiate`, 'gh:2', { sessionDescription: { type: 'answer', sdp: 'a' } })).status).toBe(502);
  });
});
